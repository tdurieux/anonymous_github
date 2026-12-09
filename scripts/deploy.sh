#!/usr/bin/env bash
# Zero-downtime redeploy:
#   build → blue/green streamer swap → recreate API.
# Upgrading legacy owner alerts pauses application containers before backfill.
# Skips everything if the rebuilt image hasn't changed (FORCE=1 to override).
set -euo pipefail
cd "$(dirname "$0")/.."

export DOCKER_BUILDKIT=1
export COMPOSE_DOCKER_CLI_BUILD=1

IMAGE="${IMAGE:-tdurieux/anonymous_github:v2}"
REPLICAS="${STREAMER_REPLICAS:-4}"
TIMEOUT="${HEALTH_TIMEOUT:-90}"
FORCE="${FORCE:-0}"
COORDINATED_RESTART="${COORDINATED_RESTART:-0}"

log()  { printf '==> %s\n' "$*"; }
warn() { printf '!!  %s\n' "$*" >&2; }

# Local, finite deployment evidence. Collection is opt-in via a pre-created file.
# Logging failure must never change deployment behavior or expose shell commands.
deployment_started=$(date +%s)
restart_started=0
deployment_id=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || true)
[[ $deployment_id =~ ^[a-f0-9-]{36}$ ]] || deployment_id=""
deployment_release=${APP_RELEASE:-unknown}
[[ $deployment_release =~ ^[a-f0-9]{7,40}$ ]] || deployment_release=unknown
deployment_operation=${DEPLOY_OPERATION:-deploy}
[[ $deployment_operation == rollback ]] || deployment_operation=deploy
deployment_outcome=completed
deployment_event() {
    local phase="$1" outcome="$2" code="$3" now elapsed restart_ms record
    now=$(date +%s); elapsed=$(( (now - deployment_started) * 1000 )); restart_ms=0
    if (( restart_started > 0 )); then restart_ms=$(( (now - restart_started) * 1000 )); fi
    printf -v record '{"timestamp":"%s","service":"api","severity":"%s","event":"deployment","deploymentId":"%s","release":"%s","deploymentOperation":"%s","deploymentPhase":"%s","deploymentOutcome":"%s","ms":%d,"restartMs":%d,"exitCode":%d}' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$([[ $code == 0 ]] && echo info || echo error)" "$deployment_id" "$deployment_release" "$deployment_operation" "$phase" "$outcome" "$elapsed" "$restart_ms" "$code"
    printf '%s\n' "$record" || true
    if [[ -n ${DEPLOY_EVENT_FILE:-} ]]; then
        if [[ -f $DEPLOY_EVENT_FILE && ! -L $DEPLOY_EVENT_FILE ]]; then
            (printf '%s\n' "$record" >> "$DEPLOY_EVENT_FILE") 2>/dev/null || warn "deployment event file unavailable"
        else warn "deployment event file must already exist and must not be a symlink"; fi
    fi
    return 0
}
restart_event() {
    if (( restart_started == 0 )); then restart_started=$(date +%s); deployment_event restart started 0; fi
}
deployment_finished() {
    local code=$?
    if (( code != 0 )); then deployment_outcome=failed; fi
    deployment_event finish "$deployment_outcome" "$code"
    exit "$code"
}
trap deployment_finished EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
deployment_event start started 0

image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

wait_healthy() {
    local name="$1" waited=0 status
    while (( waited < TIMEOUT )); do
        status="$(docker inspect -f \
            '{{if .State.Health}}{{.State.Health.Status}}{{else if .State.Running}}running{{else}}stopped{{end}}' \
            "$name" 2>/dev/null || echo missing)"
        [[ $status == healthy || $status == running ]] && return 0
        sleep 2; waited=$((waited + 2))
    done
    warn "$name not healthy after ${TIMEOUT}s (status=$status)"
    return 1
}

# Application services. anonymous_github (web) and streamer run several
# replicas behind Traefik; worker runs queue jobs, schedules and maintenance.
APP_SERVICES=(anonymous_github worker streamer)
WEB_REPLICAS="${WEB_REPLICAS:-2}"

list_running() {
    docker compose ps --status running --format '{{.Name}}' "$1" 2>/dev/null
}

# Wait for every container given, in parallel.
wait_all_healthy() {
    local pids=() fail=0 name pid
    for name in "$@"; do wait_healthy "$name" & pids+=($!); done
    for pid in "${pids[@]}"; do wait "$pid" || fail=1; done
    return "$fail"
}

# (Re)create a service at a replica count and wait until all are healthy.
start_service() {
    local service="$1" replicas="$2" names=()
    docker compose up -d --no-deps --force-recreate --timeout 30 --scale "${service}=${replicas}" "$service"
    mapfile -t names < <(list_running "$service")
    [[ ${#names[@]} == "$replicas" ]] || { warn "$service replica count does not match ${replicas}"; exit 1; }
    wait_all_healthy "${names[@]}" || exit 1
}

start_routing() {
    docker compose up -d --no-deps docker-socket-proxy traefik
    wait_healthy "$(docker compose ps -q traefik | head -1)" || exit 1
}

# Every application writer is stopped: start the routing layer, streamers,
# web replicas, then the worker. Used by coordinated restarts and migrations.
start_application() {
    start_routing
    start_service streamer "$REPLICAS"
    start_service anonymous_github "$WEB_REPLICAS"
    start_service worker 1
    docker compose up -d --no-deps --remove-orphans traefik >/dev/null
}

stop_application() {
    docker compose stop -t 30 "${APP_SERVICES[@]}"
    for app in "${apps[@]}"; do
        [[ $(docker inspect -f '{{.State.Running}}' "$app") == false ]] || { warn "$1 $app is still running"; exit 1; }
    done
}

# Rolling update of an HTTP service behind Traefik: start replacements next to
# the old replicas, wait until they are healthy (Traefik routes only to healthy
# containers), then stop the old ones. On SIGTERM they fail their health
# checks for SHUTDOWN_DRAIN_MS so Traefik stops routing to them, finish
# in-flight requests and exit.
rollout() {
    local service="$1" replicas="$2" stop_timeout="${3:-30}" olds=() news=() name
    mapfile -t olds < <(list_running "$service")
    log "Rolling ${service} (${#olds[@]} old → ${replicas} new)"
    docker compose up -d --no-deps --no-recreate --scale "${service}=$((${#olds[@]} + replicas))" "$service" >/dev/null
    declare -A was_old=()
    for name in "${olds[@]}"; do was_old[$name]=1; done
    while IFS= read -r name; do
        [[ -n $name && -z ${was_old[$name]:-} ]] && news+=("$name")
    done < <(list_running "$service")
    if [[ ${#news[@]} != "$replicas" ]] || ! wait_all_healthy "${news[@]}"; then
        warn "new ${service} replicas unhealthy — keeping the old ones in place"
        exit 1
    fi
    sleep "${ROUTING_SETTLE_SECONDS:-2}"  # Traefik health checks run every second
    if (( ${#olds[@]} > 0 )); then
        docker stop -t "$stop_timeout" "${olds[@]}" >/dev/null
        docker rm "${olds[@]}" >/dev/null
    fi
    docker compose up -d --no-deps --no-recreate --scale "${service}=${replicas}" "$service" >/dev/null
}

# Capture application writers, including stopped containers from a rollback.
# Older instances can release recipient guards, so they must stop before
# a new instance marks permanent-suppression migration complete.
application_ids="$(docker compose ps --all -q "${APP_SERVICES[@]}")"
apps=()
if [[ -n $application_ids ]]; then mapfile -t apps <<<"$application_ids"; fi
legacy_alerts=0
for app in "${apps[@]}"; do
    protocol="$(docker inspect -f '{{index .Config.Labels "science.4open.owner-alert-protocol"}}' "$app")"
    [[ $protocol == recipient-v2 ]] || legacy_alerts=1
done

# Traefik adds a proxy hop in front of the API. A TRUST_PROXY hop count would
# then resolve every visitor to Traefik's side of the bridge and the rate
# limiters would treat all traffic as one client; the subnet form is immune.
if grep -Eq '^[[:space:]]*TRUST_PROXY[[:space:]]*=[[:space:]]*["'\'']?-?[0-9]+["'\'']?[[:space:]]*$' .env 2>/dev/null; then
    warn "TRUST_PROXY in .env is a hop count; use the subnet form (default: loopback,uniquelocal,cloudflare)"
    exit 1
fi

# 1. Build
log "Building image"
before="$(image_id "$IMAGE")"
docker compose build anonymous_github
after="$(image_id "$IMAGE")"

# Validate replacement configuration before stopping any working container.
# A healthy HTTP endpoint does not prove that the GitHub App key is mounted.
log "Checking GitHub App configuration in anonymous_github and streamer"
checks=()
for service in anonymous_github streamer; do
    docker compose run --rm --no-deps --entrypoint node "$service" ./build/scripts/check-github-app-key.js & checks+=($!)
done
for check in "${checks[@]}"; do wait "$check"; done

if [[ $legacy_alerts == 1 ]]; then
    protocol="$(docker image inspect -f '{{index .Config.Labels "science.4open.owner-alert-protocol"}}' "$IMAGE")"
    [[ $protocol == recipient-v2 ]] || { warn "replacement image lacks recipient alert migration support"; exit 1; }
    TIMEOUT="${MIGRATION_HEALTH_TIMEOUT:-900}"
    log "Pausing legacy application writers before recipient alert migration"
    restart_event
    stop_application "legacy writer"
    log "Preparing claim reconciliation, including claims written after rollback"
    docker compose run --rm --no-deps --entrypoint node anonymous_github ./build/scripts/reconcile-legacy-owner-alerts.js
    log "Starting the application after legacy writers stopped"
    start_application
    docker compose ps
    exit 0
fi

# Cache index upgrades and budget changes must not overlap old/new writers.
# Set COORDINATED_RESTART=1 explicitly when enabling shared caching for the
# first time. With caching already on, coordinate only when a writer's cache
# settings or the cache index code differ from the replacement; any doubt
# (unknown release, unreadable history) coordinates too.
CACHE_CODE=(src/core/blob-cache.ts src/core/cache-coordination.ts)
new_release="${APP_RELEASE:-$(git rev-parse HEAD 2>/dev/null || true)}"
cache_settings() { grep -E '^SHARED_CACHE_[A-Z_]*=' | sed -E 's/[[:space:]]+$//; s/=(["'\''])(.*)\1$/=\2/' | sort; }
new_cache="$(cache_settings < .env 2>/dev/null || true)"
for app in "${apps[@]}"; do
    env_lines="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app")"
    grep -qx 'SHARED_CACHE_ENABLED=true' <<<"$env_lines" || continue
    old_release="$(sed -n 's/^APP_RELEASE=//p' <<<"$env_lines")"
    if [[ $(cache_settings <<<"$env_lines") != "$new_cache" ]]; then
        log "Shared cache settings changed in $app"
        COORDINATED_RESTART=1
    elif [[ ! $old_release =~ ^[a-f0-9]{7,40}$ || ! $new_release =~ ^[a-f0-9]{7,40}$ ]] \
        || ! git diff --quiet "$old_release" "$new_release" -- "${CACHE_CODE[@]}" 2>/dev/null; then
        log "Shared cache code changed (or unknown) since ${old_release:-unknown release} in $app"
        COORDINATED_RESTART=1
    fi
done
if [[ $COORDINATED_RESTART == 1 ]]; then
    log "Coordinated application restart for shared cache compatibility"
    restart_event
    stop_application "cache writer"
    start_application
    docker compose ps
    exit 0
fi

# 2. Cold start
mapfile -t olds < <(list_running streamer)
if [[ ${#olds[@]} -eq 0 ]]; then
    log "Cold start — bringing the whole stack up"
    restart_event
    docker compose up -d --remove-orphans --scale "streamer=${REPLICAS}" --scale "anonymous_github=${WEB_REPLICAS}"
    mapfile -t started < <(docker compose ps -q traefik "${APP_SERVICES[@]}")
    wait_all_healthy "${started[@]}" || exit 1
    docker compose ps
    exit 0
fi

# 3. No-op if image unchanged
if [[ -n $before && $before == "$after" && $FORCE != 1 ]]; then
    deployment_outcome=unchanged
    log "Image unchanged — nothing to deploy (FORCE=1 to override)"
    docker compose ps
    exit 0
fi

# 4. One-time switch from the single published API to Traefik. New streamers
#    and web replicas start next to the old containers; only the hand-over of
#    the published port (old API stops, Traefik starts) interrupts service.
#    Older releases ignore SIGTERM, so the old API gets a short stop timeout.
if [[ -z $(list_running traefik) ]]; then
    log "Switching to the Traefik layout"
    restart_event
    docker compose up -d --no-deps docker-socket-proxy
    rollout streamer "$REPLICAS"
    rollout anonymous_github "$WEB_REPLICAS" "${LAYOUT_SWITCH_STOP_SECONDS:-5}"
    start_routing
    log "Starting worker"
    start_service worker 1
    docker compose up -d --no-deps --remove-orphans traefik >/dev/null
    docker compose ps
    exit 0
fi

# 5. Rolling update: streamers, then web replicas, then the worker. Visitors
#    see no restart: Traefik only routes to healthy replicas.
restart_event
start_routing
rollout streamer "$REPLICAS"
rollout anonymous_github "$WEB_REPLICAS"
log "Restarting worker"
start_service worker 1
docker compose up -d --no-deps --remove-orphans traefik >/dev/null

docker compose ps
