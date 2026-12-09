import "./mongoose-options";
import { model, Schema } from "mongoose";

/**
 * Per-folder file counts of one immutable tree generation, so a large
 * repository is counted once (at download) instead of on the first visit
 * after every API restart or cache expiry. `_id` is the cache key.
 */
const schema = new Schema({
  _id: { type: String, required: true },
  rows: { type: [{ _id: String, count: Number }], default: [] },
  createdAt: { type: Date, default: Date.now },
}, { versionKey: false });
// Retired generations are never read again; let them age out.
schema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });
export default model<{ _id: string; rows: { _id: string; count: number }[]; createdAt: Date }>("FolderCount", schema, "foldercounts");
