import { IRepository } from "./repositories.types";
import { Schema } from "mongoose";

const RepositorySchema = new Schema<IRepository>({
  externalId: {
    type: String,
    index: { unique: true },
  },
  name: {
    type: String,
    index: true,
  },
  url: String,
  source: {
    type: String,
    default: "github",
  },
  hasPage: { type: Boolean, default: false },
  private: Boolean,
  pageSource: {
    branch: { type: String },
    path: String,
  },
  branches: [
    {
      name: { type: String },
      commit: String,
      readme: String,
    },
  ],
  defaultBranch: String,
  size: Number,
  status: {
    type: String,
    default: "ready",
  },
  dateOfEntry: {
    type: Date,
    default: Date.now,
  },
});

export default RepositorySchema;
