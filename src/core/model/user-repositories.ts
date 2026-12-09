import "./mongoose-options";
import { model, Schema } from "mongoose";

export type RepositoryConnection = "oauth" | "github-app";

/**
 * One GitHub repository a user can pick on the anonymize page, as seen through
 * one connection. The landing picker pages and searches these rows instead of
 * calling GitHub. Rows are written by a full sync (`syncId`) and by App
 * webhooks (`syncedAt`), so a sync only removes rows it did not see that no
 * webhook touched after the sync started.
 */
const schema = new Schema({
  ownerId: { type: String, required: true },
  connection: { type: String, enum: ["oauth", "github-app"], required: true },
  repositoryId: { type: Number, required: true },
  fullName: { type: String, required: true },
  /** Lower-case `fullName`, used for sorting and substring search. */
  nameKey: { type: String, required: true },
  private: Boolean,
  defaultBranch: String,
  githubUpdatedAt: Date,
  pushedAt: Date,
  /** App rows only: the installation that grants access. */
  installationId: Number,
  /** Hidden while the installation is suspended; restored on unsuspend. */
  suspended: { type: Boolean, default: undefined },
  syncId: String,
  syncedAt: { type: Date, required: true },
});
schema.index({ ownerId: 1, connection: 1, repositoryId: 1 }, { unique: true });
// Matches the picker sort, so a page never sorts in memory.
schema.index({ ownerId: 1, connection: 1, nameKey: 1, repositoryId: 1 });
schema.index({ repositoryId: 1 });
schema.index({ installationId: 1 }, { partialFilterExpression: { installationId: { $exists: true } } });
export const UserRepositoryModel = model("UserRepository", schema);

/** Per user and connection: when the list was last complete, and the sync lock. */
const syncSchema = new Schema({
  ownerId: { type: String, required: true },
  connection: { type: String, enum: ["oauth", "github-app"], required: true },
  /** Last time a full sync finished. Absent until the first one completes. */
  syncedAt: Date,
  lockId: String,
  lockUntil: Date,
  startedAt: Date,
  /** Set by installation changes; a sync started after it clears it. */
  needsSyncAt: Date,
  /** GitHub asked us to slow down: no sync before this time. */
  retryAfter: Date,
  error: String,
});
syncSchema.index({ ownerId: 1, connection: 1 }, { unique: true });
export const UserRepositorySyncModel = model("UserRepositorySync", syncSchema);
