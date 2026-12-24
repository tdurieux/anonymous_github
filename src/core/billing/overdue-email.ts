import { BillingGrant } from "./models";
import { NEVER_EXPIRATION_GRACE_MS } from "./config";
import RepositoryModel from "../model/anonymizedRepositories/anonymizedRepositories.model";
import UserModel from "../model/users/users.model";
import { notificationEmail } from "../owner-notifications";
import { appUrl, emailEnabled, sendEmail } from "../email-template";
import { RepositoryStatus } from "../types";
import { createLogger } from "../logger";

const logger = createLogger("billing");
export const OVERDUE_STATUSES = ["past_due", "unpaid"];
const day = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Tell the owner once per unpaid invoice that their subscription payment failed. */
export async function notifyPaymentOverdue(grantId: string, invoiceId: string, amount?: { value: number; currency: string }): Promise<void> {
  if (!emailEnabled()) return;
  try {
    const grant = await BillingGrant.findById(grantId).lean();
    if (!grant?.owner || grant.revoked || !OVERDUE_STATUSES.includes(grant.status || "") || !["author_monthly", "author_annual"].includes(grant.planId || "")) return;
    const owner = await UserModel.findOne({ _id: grant.owner, status: { $nin: ["removed", "banned"] } }).lean();
    const to = owner && notificationEmail(owner.emails, owner.notificationEmail);
    if (!to) return;
    const claim = await BillingGrant.updateOne({ _id: grantId, overdueEmailInvoice: { $ne: invoiceId } }, { $set: { overdueEmailInvoice: invoiceId } });
    if (!claim.modifiedCount) return;
    const paidUntil = grant.until && grant.until.getTime() > 0 ? grant.until : undefined;
    const never = await RepositoryModel.find({ owner: grant.owner, status: RepositoryStatus.READY, "options.expirationMode": "never", billingNeverExpiresUntil: { $exists: true } })
      .select("repoId").sort({ repoId: 1 }).limit(20).lean();
    const graceEnd = paidUntil && new Date(paidUntil.getTime() + NEVER_EXPIRATION_GRACE_MS);
    const price = amount && new Intl.NumberFormat("en-GB", { style: "currency", currency: amount.currency }).format(amount.value / 100);
    const paragraphs = [
      `We could not collect the latest payment${price ? ` of ${price}` : ""} for your Anonymous GitHub subscription.${paidUntil ? ` Your paid period ended on ${day(paidUntil)}.` : ""}`,
      "Until the invoice is paid, your account uses the free limits: new repositories count toward the free allowance and paid repositories stop updating automatically. Your existing links stay online.",
    ];
    if (never.length && graceEnd) paragraphs.push(`Your never-expiring ${never.length === 1 ? "repository stays" : "repositories stay"} online until ${day(graceEnd)}. After that date, ${never.length === 1 ? "it expires" : "they expire"} unless the invoice is paid.`);
    const response = await sendEmail({ kind: "billing-overdue", recipient: to, ownerId: String(grant.owner), resourceId: grantId, resourceKind: "subscription" },
      "Your Anonymous GitHub payment did not go through", {
        preview: "Pay the open invoice to restore your subscription. Your links are still online.",
        title: "Your subscription payment did not go through",
        paragraphs,
        items: never.length && graceEnd ? never.map(r => ({ label: r.repoId, detail: `Online until ${day(graceEnd)}` })) : undefined,
        action: { label: "Pay overdue invoice", url: appUrl("/profile?billing=overdue") },
        closing: ["Paying restores your subscription right away. If you no longer need it, you can cancel it from the same page and nothing else changes."],
        reason: "You are receiving this email because you have an Anonymous GitHub subscription. You can change your alert address on the connections page.",
      }, `billing-overdue/${grantId}/${invoiceId}`);
    if (response.ok) logger.info("overdue payment email accepted", { subscriptionId: grantId });
    else {
      logger.warn("overdue payment email delivery failed", { subscriptionId: grantId, httpStatus: response.status });
      // The provider did not take it (for example, quota): the next event retries.
      if (response.status >= 400 && response.status < 500) {
        await BillingGrant.updateOne({ _id: grantId, overdueEmailInvoice: invoiceId }, { $set: { overdueEmailInvoice: null } });
      }
    }
  } catch {
    logger.warn("overdue payment email unavailable", { subscriptionId: grantId });
  }
}
