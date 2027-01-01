import { Types } from "mongoose";
import RepositoryModel from "./model/anonymizedRepositories/anonymizedRepositories.model";
import UserModel from "./model/users/users.model";
import { notificationEmail } from "./owner-notifications";
import { appUrl, emailEnabled, EmailItem, sendEmail } from "./email-template";
import { createLogger } from "./logger";
import { RepositoryStatus } from "./types";
import config from "../config";
import { emailHistoryCollection } from "./email-history";

const logger = createLogger("repository-expiration-email");
const DAY = 86400000;
/** An owner gets at most one repository expiration email in this window. */
export const DIGEST_INTERVAL_MS = 7 * DAY;
// Warn this far ahead of a scheduled expiration, and of the end of a paid
// "never expires" grace period. Expirations older than the lookback are not
// reported: they predate this email or were already handled.
export const EXPIRING_WINDOW_MS = 14 * DAY;
export const NEVER_ENDING_WINDOW_MS = 30 * DAY;
export const EXPIRED_LOOKBACK_MS = 30 * DAY;

type Kind = "expired" | "expiring" | "never";
const claimField: Record<Kind, string> = { expired: "expirationEmailClaimedFor", expiring: "expirationWarningClaimedFor", never: "billingNeverWarningClaimedFor" };
const dateField: Record<Kind, string> = { expired: "options.expirationDate", expiring: "options.expirationDate", never: "billingNeverExpiresUntil" };

function digestQueries(now: Date): Record<Kind, Record<string, unknown>> {
  const unclaimed = (kind: Kind) => ({ $expr: { $ne: [`$${claimField[kind]}`, `$${dateField[kind]}`] } });
  return {
    expired: { status: RepositoryStatus.EXPIRED, "options.expirationMode": { $in: ["remove", "redirect"] },
      "options.expirationDate": { $gt: new Date(now.getTime() - EXPIRED_LOOKBACK_MS), $lte: now }, ...unclaimed("expired") },
    expiring: { status: RepositoryStatus.READY, "options.expirationMode": { $in: ["remove", "redirect"] },
      "options.expirationDate": { $gt: now, $lte: new Date(now.getTime() + EXPIRING_WINDOW_MS) }, ...unclaimed("expiring") },
    never: { status: RepositoryStatus.READY, "options.expirationMode": "never",
      billingNeverExpiresUntil: { $gt: now, $lte: new Date(now.getTime() + NEVER_ENDING_WINDOW_MS) }, ...unclaimed("never") },
  };
}

const day = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

// After the provider refuses for quota or rate, wait before trying again.
const PROVIDER_BACKOFF_MS = 60 * 60 * 1000;
let providerBlockedUntil = 0;
/** Test hook: forget a provider refusal. */
export function resetDigestBackoff() { providerBlockedUntil = 0; }
/** Expiration emails the provider accepted, or may have accepted, in the last 24 hours. */
async function digestsSentToday(now: Date) {
  return emailHistoryCollection().countDocuments({ kind: "repository-expiration", state: { $in: ["accepted", "sending", "unknown"] },
    createdAt: { $gt: new Date(Date.now() - DAY) } });
}
async function digestAllowed(now: Date) {
  return now.getTime() >= providerBlockedUntil && await digestsSentToday(now) < config.REPOSITORY_DIGEST_DAILY_LIMIT;
}

/**
 * Send one email listing an owner's expired and soon-expiring repositories,
 * at most once per DIGEST_INTERVAL_MS. Each repository is reported once per
 * date, so a repository that is not reported now is reported next time.
 */
export async function sendRepositoryDigest(ownerId: string | Types.ObjectId, now = new Date()): Promise<void> {
  if (!emailEnabled()) return;
  try {
    const owner = await UserModel.findOne({ _id: ownerId, status: { $nin: ["removed", "banned"] } }).select("+repositoryDigestSentAt").lean();
    const to = owner && notificationEmail(owner.emails, owner.notificationEmail);
    if (!owner || !to) return;
    const since = new Date(now.getTime() - DIGEST_INTERVAL_MS);
    if (owner.repositoryDigestSentAt && owner.repositoryDigestSentAt > since) return;
    if (!await digestAllowed(now)) return;
    const queries = digestQueries(now);
    const found: { kind: Kind; repo: { _id: Types.ObjectId; repoId: string; options: { expirationMode?: string; expirationDate?: Date }; billingNeverExpiresUntil?: Date } }[] = [];
    for (const kind of Object.keys(queries) as Kind[]) {
      const repos = await RepositoryModel.find({ owner: owner._id, ...queries[kind] }).select("repoId options.expirationMode options.expirationDate billingNeverExpiresUntil")
        .sort({ [dateField[kind]]: 1 }).limit(50).lean();
      for (const repo of repos) found.push({ kind, repo: repo as never });
    }
    if (!found.length) return;
    // The owner claim is the weekly limit, shared by every worker.
    const claimed = await UserModel.updateOne({ _id: owner._id, $or: [{ repositoryDigestSentAt: null }, { repositoryDigestSentAt: { $lte: since } }] },
      { $set: { repositoryDigestSentAt: now } }).exec();
    if (!claimed.modifiedCount) return;
    const reported: typeof found = [];
    for (const entry of found) {
      const date = entry.kind === "never" ? entry.repo.billingNeverExpiresUntil : entry.repo.options.expirationDate;
      const result = await RepositoryModel.updateOne({ _id: entry.repo._id, owner: owner._id, [dateField[entry.kind]]: date, [claimField[entry.kind]]: { $ne: date } },
        { $set: { [claimField[entry.kind]]: date } }).exec();
      if (result.matchedCount) reported.push(entry);
    }
    if (!reported.length) {
      // Nothing left to say: give the weekly slot back.
      await UserModel.updateOne({ _id: owner._id, repositoryDigestSentAt: now },
        owner.repositoryDigestSentAt ? { $set: { repositoryDigestSentAt: owner.repositoryDigestSentAt } } : { $unset: { repositoryDigestSentAt: 1 } }).exec();
      return;
    }
    const list = (kind: Kind, detail: (r: typeof found[number]["repo"]) => string): EmailItem[] =>
      reported.filter(e => e.kind === kind).map(e => ({ label: e.repo.repoId, detail: detail(e.repo) }));
    const expired = list("expired", r => `${r.options.expirationMode === "redirect" ? "Redirects since" : "Expired"} ${day(r.options.expirationDate!)}`);
    const expiring = list("expiring", r => `${r.options.expirationMode === "redirect" ? "Redirects" : "Expires"} ${day(r.options.expirationDate!)}`);
    const never = list("never", r => `Expires ${day(r.billingNeverExpiresUntil!)}`);
    const paragraphs: string[] = [];
    if (expiring.length || never.length) paragraphs.push(`${expiring.length + never.length === 1 ? "One of your anonymized repositories expires" : `${expiring.length + never.length} of your anonymized repositories expire`} soon. Reviewers will no longer be able to open ${expiring.length + never.length === 1 ? "it" : "them"} after that date.`);
    if (never.length) paragraphs.push("Never-expiring links stay online for 90 days after a subscription ends. Renew your subscription or pay an overdue invoice to keep them online.");
    if (expiring.length) paragraphs.push("If your review is still running, you can choose a later date in the repository settings.");
    if (expired.length) paragraphs.push(`${expired.length === 1 ? "One repository has" : `${expired.length} repositories have`} expired since we last wrote. ${expired.length === 1 ? "Its" : "Their"} anonymized content is no longer available.`);
    const subject = expiring.length || never.length ? "Your anonymized repositories expire soon" : expired.length === 1 ? "Your Anonymous GitHub repository has expired" : "Your Anonymous GitHub repositories have expired";
    const response = await sendEmail({ kind: "repository-expiration", recipient: to, ownerId: String(owner._id),
      resourceId: String(reported[0].repo._id), resourceKind: "repository" }, subject, {
      preview: [...never, ...expiring, ...expired].slice(0, 3).map(i => `${i.label}: ${i.detail}`).join(" · "),
      title: expiring.length || never.length ? "Repositories expiring soon" : "Repository expiration",
      paragraphs, items: [...never, ...expiring, ...expired],
      action: { label: "Open your dashboard", url: appUrl("/dashboard") },
      reason: "You are receiving this email because you own these repositories on Anonymous GitHub. We send at most one expiration email per week. You can change your alert address on the connections page.",
    }, `repository-digest/${owner._id}/${now.getTime()}`);
    if (response.ok) { logger.info("repository expiration email accepted", { repositories: reported.length }); return; }
    logger.warn("repository expiration email delivery failed", { httpStatus: response.status });
    // A 4xx answer means the provider did not take the email: release the
    // claims so it is sent later. A 5xx or a timeout may have been delivered.
    if (response.status >= 400 && response.status < 500) {
      if (response.status === 429) providerBlockedUntil = Date.now() + PROVIDER_BACKOFF_MS;
      for (const entry of reported) {
        const date = entry.kind === "never" ? entry.repo.billingNeverExpiresUntil : entry.repo.options.expirationDate;
        await RepositoryModel.updateOne({ _id: entry.repo._id, [claimField[entry.kind]]: date }, { $set: { [claimField[entry.kind]]: null } }).exec();
      }
      await UserModel.updateOne({ _id: owner._id, repositoryDigestSentAt: now },
        { $set: { repositoryDigestSentAt: owner.repositoryDigestSentAt || null } }).exec();
    }
  } catch {
    // Email delivery must not interrupt expiration or expose addresses in logs.
    logger.warn("repository expiration email unavailable");
  }
}

/** Called when a repository expires: report it now unless this week's email was already sent. */
export async function notifyRepositoryExpired(id: Types.ObjectId, now = new Date()): Promise<void> {
  if (!emailEnabled()) return;
  try {
    const repo = await RepositoryModel.findOne({ _id: id, status: RepositoryStatus.EXPIRED }).select("owner").lean();
    if (repo) await sendRepositoryDigest(repo.owner as Types.ObjectId, now);
  } catch { logger.warn("repository expiration email unavailable"); }
}

/** Find every owner with something to report and send their weekly email. */
export async function runRepositoryDigests(now = new Date()): Promise<void> {
  if (!emailEnabled()) return;
  // Most urgent first: the daily limit leaves the rest for later runs.
  const urgency = new Map<string, number>();
  const queries = digestQueries(now);
  for (const kind of Object.keys(queries) as Kind[]) {
    const rows = await RepositoryModel.aggregate<{ _id: Types.ObjectId; first: Date }>([{ $match: queries[kind] },
      { $group: { _id: "$owner", first: { $min: `$${dateField[kind]}` } } }]);
    for (const row of rows) {
      // Expired repositories are news, not warnings: they wait behind upcoming expirations.
      const rank = new Date(row.first).getTime() + (kind === "expired" ? 365 * DAY : 0);
      urgency.set(String(row._id), Math.min(urgency.get(String(row._id)) ?? Infinity, rank));
    }
  }
  for (const [owner] of [...urgency].sort((a, b) => a[1] - b[1])) {
    if (!await digestAllowed(now)) return;
    await sendRepositoryDigest(owner, now);
  }
}
