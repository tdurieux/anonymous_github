# Deployment

## Layout

```
Cloudflare → nginx (host: TLS, edge logs, bulk limits)
           → traefik  ($EXPOSED_PORT, routes only to healthy containers)
               ├─ anonymous_github ×2   web API, HTTP only
               └─ streamer ×4          (API → traefik:8081 → streamer)
             worker ×1                 BullMQ workers, schedules, maintenance
             mongodb, redis
```

- **anonymous_github** serves HTTP only. It enqueues jobs but never processes them, so any number of replicas can run.
- **worker** (`build/worker/index.js`) runs queue workers, scheduled jobs and billing/storage maintenance. There is exactly one. Restarting it never affects visitors: queued jobs wait in Redis and interrupted ones are retried.
- **streamer** fetches and anonymizes repository content for the API.
- **traefik** discovers containers through `docker-socket-proxy` (read-only: containers and events) and routes to a replica only while its Docker health check passes and its own 1 s health probe (`/healthcheck`) answers 200. Routing is set by the `traefik.*` labels in `docker-compose.yml`.

## Shutdown

On SIGTERM, web and streamer replicas:

1. answer `/healthcheck` with 503 for `SHUTDOWN_DRAIN_MS` (3 s), while still serving requests with `Connection: close`, so Traefik takes them out of rotation;
2. stop accepting connections and finish in-flight requests (up to 8–10 s);
3. close Redis and MongoDB, then exit.

The worker stops taking jobs, waits up to 15 s for active ones (the rest are released and retried), stops schedules and exits. A hard deadline (20–25 s) always exits before Docker's 30 s kill.

## `scripts/deploy.sh`

A normal deploy rolls every service:

1. Build the image and run the GitHub App key preflight in both services.
2. For `streamer`, then `anonymous_github`: start the new replicas next to the old ones, wait until they are healthy, then stop the old ones (they drain as above). If a new replica is unhealthy, the old ones keep running and the deploy fails.
3. Recreate the worker.

Visitors see no restart. A full stop-and-start (`stop_application` / `start_application`) is used only when old and new writers must not overlap:

- legacy owner-alert writers need the recipient migration;
- shared-cache settings or index code changed since the running release (see `shared-cache.md`), or `COORDINATED_RESTART=1`.

Two things still interrupt service briefly:

- **Changing Traefik's own configuration** (its `command:` or image) recreates Traefik, about 1 s without routing.
- **Changing a `traefik.*` label** between releases: while old and new replicas carry different definitions of the same router or service, Traefik drops it. Rename the router/service when changing its definition, or change labels in a release deployed with a coordinated restart.

### First deploy of this layout

Before this layout, the API published `$EXPOSED_PORT` itself. When `deploy.sh` finds no running Traefik, it starts new streamers and web replicas next to the old containers, then stops the old API (5 s timeout: older releases ignore SIGTERM) and starts Traefik on the freed port. Local test: 4 s of refused connections.

Required configuration change: **`TRUST_PROXY` must use the subnet form** (the default, `loopback,uniquelocal,cloudflare`). Traefik adds one proxy hop; with a hop count such as `TRUST_PROXY=1`, every visitor would share the Traefik-side address and the rate limiters would treat all traffic as one client. Traefik trusts `X-Forwarded-For` only from private and loopback addresses (nginx).
