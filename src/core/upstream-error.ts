import AnonymousError from "./AnonymousError";

const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE", "ERR_GOT_REQUEST_ERROR",
]);

/** HTTP status of a got (`response.statusCode`) or Octokit (`status`) failure. */
export function upstreamStatus(error: unknown): number | undefined {
  const value = error as { response?: { statusCode?: number }; status?: number } | null;
  const status = value?.response?.statusCode ?? value?.status;
  return Number.isInteger(status) && status! >= 400 && status! <= 599 ? status : undefined;
}

/** got's HTTPError/RequestError and Octokit's HttpError: a GitHub or CDN reply, not a bug. */
export function isUpstreamError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof AnonymousError) return false;
  if (["HTTPError", "HttpError", "RequestError"].includes(error.name)) return true;
  return NETWORK_CODES.has(String((error as { code?: unknown }).code));
}

/**
 * Give a raw GitHub failure (repository level: archive, metadata, branches) an
 * error code, so its log record and reply say what happened instead of
 * "HTTPError". Anything else is returned unchanged.
 */
export function codeUpstreamError(error: unknown): unknown {
  if (!isUpstreamError(error)) return error;
  const status = upstreamStatus(error);
  const cause = error as Error;
  if (status === 401 || status === 403 || status === 404)
    return new AnonymousError("repo_not_accessible", { httpStatus: status, cause });
  if (status === 429) return new AnonymousError("github_rate_limit_exceeded", { httpStatus: 429, cause });
  if (status !== undefined && status >= 500) return new AnonymousError("github_unavailable", { httpStatus: 502, cause });
  return new AnonymousError("upstream_error", { httpStatus: 502, cause });
}
