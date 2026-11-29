import { subscribe } from "diagnostics_channel";
import { isIP } from "net";
import config from "../config";
import { logContext, LogContext } from "./log-context";
import { createLogger } from "./logger";
import { UPSTREAM_ENDPOINT_SEGMENTS } from "./log-schema";

const logger = createLogger("external-request");

// Literal path segments that may appear in an endpoint label. Every other
// segment becomes a placeholder, so a label never carries a repository, owner,
// file path, token or identifier.
const SEGMENTS = new Set(UPSTREAM_ENDPOINT_SEGMENTS);
// The segment after one of these is always an identifier.
const ID_AFTER = new Set(["users", "gists", "applications", "installations", "repositories", "pulls", "issues", "orgs", "commits", "branches"]);
// Anything below these is a ref or file path; only the endpoint matters.
const TAIL_AFTER = new Set(["contents", "trees", "blobs", "refs", "zipball", "tarball", "readme"]);

/** A fixed label for a GitHub endpoint, e.g. "/repos/{owner}/{repo}/contents/*". */
export function githubEndpoint(path: string): string {
  const segments = path.split(/[?#]/, 1)[0].split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < segments.length && out.length < 8; i++) {
    const segment = segments[i];
    if (i === 0 && segment === "repos") { out.push("repos", "{owner}", "{repo}"); i += 2; continue; }
    if (i > 0 && ID_AFTER.has(segments[i - 1]) && out[out.length - 1] === segments[i - 1]) { out.push("{id}"); continue; }
    if (!SEGMENTS.has(segment)) { out.push("{id}"); continue; }
    out.push(segment);
    if (TAIL_AFTER.has(segment) && i < segments.length - 1) { out.push("*"); break; }
  }
  return "/" + out.join("/");
}

const KNOWN_HOSTS = ["github.com", "api.github.com", "codeload.github.com", "raw.githubusercontent.com",
  "media.githubusercontent.com", "gist.githubusercontent.com", "objects.githubusercontent.com",
  "cdn.jsdelivr.net", "api.resend.com", "api.stripe.com"];

const hostOf = (value: string | null | undefined): string | undefined => {
  if (!value) return undefined;
  try { return new URL(value).hostname.toLowerCase(); } catch { return undefined; }
};

/** Internal hops (streamer, databases, log store) are not external services. */
function isInternal(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  return !bare.includes(".") || isIP(bare) !== 0 || /\.(?:local|internal|localhost|svc|cluster\.local)$/.test(bare) ||
    bare === hostOf(config.STREAMER_ENTRYPOINT);
}

export interface ExternalRequest { method: string; host: string; path: string; status?: number; error?: unknown; ms: number }

/** The record written for one outbound request, or null for an internal hop. */
export function externalRequestFields(request: ExternalRequest): Record<string, unknown> | null {
  const host = request.host.toLowerCase().replace(/:\d+$/, "");
  if (isInternal(host)) return null;
  const method = request.method.toUpperCase();
  const fields: Record<string, unknown> = {
    upstreamMethod: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? method : "OTHER",
    hostname: KNOWN_HOSTS.includes(host) ? host : host === hostOf(config.S3_ENDPOINT) ? "storage" : "other",
    ms: Math.round(request.ms),
  };
  if (host === "api.github.com" || host === "github.com") fields.upstreamEndpoint = githubEndpoint(request.path);
  if (request.status !== undefined) fields.upstreamStatus = request.status;
  if (request.error) {
    const code = (request.error as { code?: unknown }).code;
    fields.code = typeof code === "string" ? code : "upstream_error";
  }
  return fields;
}

interface Pending { method: string; host: string; path: string; started: number; context?: LogContext }
const pending = new WeakMap<object, Pending>();

function finish(key: object, status?: number, error?: unknown) {
  const entry = pending.get(key);
  if (!entry) return;
  pending.delete(key);
  const fields = externalRequestFields({ ...entry, status, error, ms: performance.now() - entry.started });
  if (!fields) return;
  // Diagnostics callbacks may run outside the caller's async context.
  const log = () => logger.info("external request", fields);
  if (entry.context) logContext.run(entry.context, log); else log();
}

let installed = false;
/** Log one record per outbound HTTP request (fetch and node:http clients). */
export function installExternalRequestLogging() {
  if (installed) return;
  installed = true;
  const start = (key: object, method: string, host: string, path: string) =>
    pending.set(key, { method, host, path, started: performance.now(), context: logContext.getStore() });

  // Global fetch (Octokit, GitHub App and OAuth calls).
  subscribe("undici:request:create", (message) => {
    const { request } = message as { request: { origin?: string | URL; method?: string; path?: string } };
    const host = hostOf(String(request.origin ?? ""));
    if (host) start(request, request.method || "GET", host, request.path || "/");
  });
  subscribe("undici:request:headers", (message) => {
    const { request, response } = message as { request: object; response: { statusCode?: number } };
    finish(request, response.statusCode);
  });
  subscribe("undici:request:error", (message) => {
    const { request, error } = message as { request: object; error: unknown };
    finish(request, undefined, error);
  });

  // node:http and node:https (got, the Stripe and AWS clients).
  subscribe("http.client.request.start", (message) => {
    const { request } = message as { request: { method?: string; host?: string; path?: string } };
    if (request.host) start(request, request.method || "GET", request.host, request.path || "/");
  });
  subscribe("http.client.response.finish", (message) => {
    const { request, response } = message as { request: object; response: { statusCode?: number } };
    finish(request, response.statusCode);
  });
  subscribe("http.client.request.error", (message) => {
    const { request, error } = message as { request: object; error: unknown };
    finish(request, undefined, error);
  });
}
