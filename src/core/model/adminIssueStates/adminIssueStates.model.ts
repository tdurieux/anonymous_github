import "../mongoose-options";
import { model, Schema } from "mongoose";

/**
 * Workflow state of one admin Errors issue, keyed by its fingerprint (issueId).
 * No document means "For review". Ignored issues keep the count and window seen
 * when they were ignored, to detect escalation.
 */
export interface IAdminIssueState {
  fingerprint: string;
  status: "reviewed" | "ignored" | "resolved";
  statusAt: Date;
  by: string;
  resolvedRelease?: string | null;
  countAtIgnore?: number | null;
  windowAtIgnore?: number | null;
}
const schema = new Schema<IAdminIssueState>({
  fingerprint: { type: String, required: true, unique: true, match: /^[a-f0-9]{16,64}$/ },
  status: { type: String, required: true, enum: ["reviewed", "ignored", "resolved"] },
  statusAt: { type: Date, required: true },
  by: { type: String, required: true },
  resolvedRelease: { type: String, default: null },
  countAtIgnore: { type: Number, default: null },
  windowAtIgnore: { type: Number, default: null },
}, { collection: "admin_issue_states" });
const AdminIssueStateModel = model<IAdminIssueState>("AdminIssueState", schema);
export default AdminIssueStateModel;
