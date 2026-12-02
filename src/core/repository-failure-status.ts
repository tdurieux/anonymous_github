export function isQuotaFailure(code?: string): boolean {
  return code === "quota_exceeded" || code === "quota_repository_limit" || code === "quota_storage_limit";
}

/**
 * The owner's GitHub access or the source repository is the problem: a
 * retry a few seconds later fails the same way, and the owner is notified.
 * Logged as warnings, not errors.
 */
const OWNER_FAILURES = new Set([
  "token_expired", "not_connected", "repo_not_found", "repo_not_accessible", "repository_not_accessible",
  "branch_not_found", "commit_not_found", "repo_empty", "repo_saml_enforcement", "repo_access_limited",
  "github_app_access_required", "github_app_reconnect_required",
]);
export function isOwnerFailure(code?: string): boolean {
  return !!code && OWNER_FAILURES.has(code);
}

/** Expected download failures: the owner or their plan must act, not us. */
export function isExpectedDownloadFailure(code?: string): boolean {
  return isQuotaFailure(code) || isOwnerFailure(code);
}

/** Persisted repository failures need the same client status as the original error. */
export function repositoryFailureStatus(code?: string): number {
  if (isQuotaFailure(code)) return 402;
  switch (code) {
    case "repo_not_found": case "branch_not_found": case "commit_not_found": return 404;
    case "repo_not_accessible": case "repository_not_accessible": return 403;
    case "token_expired": case "not_connected": return 401;
    case "github_rate_limit_exceeded": return 429;
    case "github_unavailable": return 502;
    case "repo_empty": return 409;
    default: return 500;
  }
}
