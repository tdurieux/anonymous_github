import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";

export type LogViewer = "owner" | "coauthor" | "admin" | "visitor" | "anonymous";
export interface LogContext {
  requestId?: string; hopId?: string; parentHopId?: string; jobId?: string; attempt?: number; service?: string; route?: string; method?: string; requestPath?: string;
  /** Public anonymized project IDs. */
  repoId?: string; pullRequestId?: string; gistId?: string;
  /** Internal Mongo user _id of the signed-in user or job owner. Emitted only under the rules in logIdentity. */
  userId?: string;
  viewer?: LogViewer;
}
export const logContext = new AsyncLocalStorage<LogContext>();
export const validTraceId = (value: unknown): value is string => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
// Same character set and bounds as the repository, pull request and gist ID validators.
export const validProjectId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{3,200}$/.test(value);
export const validUserId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
export const LOG_VIEWERS: readonly LogViewer[] = ["owner", "coauthor", "admin", "visitor", "anonymous"];
const PRIVILEGED_VIEWERS: readonly LogViewer[] = ["owner", "coauthor", "admin"];
export const validViewer = (value: unknown): value is LogViewer => typeof value === "string" && (LOG_VIEWERS as readonly string[]).includes(value);

/** Routes that serve anonymized content. A reviewer's identity must never be logged here. */
export function anonymizedRoute(route: unknown, service?: unknown): boolean {
  if (service === "streamer") return true;
  return typeof route === "string" && /^\/(?:api\/repo\/:(?:repoId|id)(?:\/|$)|r\/|w\/|viewer\/|api\/pr\/|api\/gist\/)/.test(route);
}
/** Signed-in account pages where the actor is the account holder, never a reviewer. */
export function accountRoute(route: unknown): boolean {
  return typeof route === "string" && (["/dashboard", "/anonymize", "/profile", "/api/repo", "/api/anonymize-preview",
    "/api/conferences/plans", "/conference/:id", "/github/:action"].includes(route)
    || /^\/api\/(?:user|billing|admin)(?:\/|$)/.test(route) || /^\/api\/repo\/:owner\/:repo(?:\/|$)/.test(route));
}

/** Add validated identity fields to the current request or job. Invalid values are dropped. */
export function setLogContext(fields: Pick<LogContext, "repoId" | "pullRequestId" | "gistId" | "userId" | "viewer">) {
  const store = logContext.getStore();
  if (!store) return;
  for (const key of ["repoId", "pullRequestId", "gistId"] as const) if (validProjectId(fields[key])) store[key] = fields[key];
  if (validUserId(fields.userId)) store.userId = fields.userId;
  if (validViewer(fields.viewer)) store.viewer = fields.viewer;
}

/**
 * Identity fields for one record, read from the request or job context only.
 * Logger arguments may supply repoId in jobs and on anonymized routes; other
 * identity fields from arguments are ignored because code such as the gist
 * downloader logs upstream IDs under similar names.
 *
 * Double-blind rule: on anonymized-content routes, userId is emitted only for
 * the project's owner, a co-author or an admin. Visitors and anonymous readers
 * get a viewer label and no userId. Requests on any other route (assets,
 * "other", webhooks) get no userId.
 *
 * Requests carry userId on warn and error records only. The app calls
 * /api/user on every page load, so a userId on routine info records would sit
 * milliseconds before the repoId of the anonymized page a signed-in reviewer
 * opens, and matching timestamps would tell who reviewed what. Jobs are the
 * owner's own work and keep it at every level.
 */
export function logIdentity(context: LogContext, details: Record<string, unknown> = {}, level?: string) {
  const out: Record<string, string> = {};
  const { route, service, viewer, userId } = context;
  // Upstream lookups (/api/repo/:owner/:repo) put an owner name where a repoId would sit.
  const argumentRepoId = anonymizedRoute(route, service) || (route === undefined && service === "worker") ? details.repoId : undefined;
  const repoId = context.repoId ?? argumentRepoId;
  if (validProjectId(repoId)) out.repoId = repoId;
  if (validProjectId(context.pullRequestId)) out.pullRequestId = context.pullRequestId;
  if (validProjectId(context.gistId)) out.gistId = context.gistId;
  if (validViewer(viewer)) out.viewer = viewer;
  if (validUserId(userId)) {
    const privileged = validViewer(viewer) && PRIVILEGED_VIEWERS.includes(viewer);
    const job = route === undefined && service === "worker";
    const visible = validViewer(viewer) || anonymizedRoute(route, service) ? privileged : accountRoute(route) || job;
    if (visible && (job || level === "warn" || level === "error")) out.userId = userId;
  }
  return out;
}

export function jobTrace(ownerId?: unknown) {
  const requestId = logContext.getStore()?.requestId;
  const owner = ownerId == null ? undefined : String(ownerId);
  return { logJobId: randomUUID(), ...(requestId ? { requestId } : {}), ...(validUserId(owner) ? { ownerId: owner } : {}) };
}
