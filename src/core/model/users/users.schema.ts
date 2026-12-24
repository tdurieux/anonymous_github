import { IUser } from "./users.types";
import { Schema } from "mongoose";

const UserSchema = new Schema<IUser>({
  reviewConsentRevision: { type: Number, select: false },
  accessTokens: {
    github: { type: String, select: false },
  },
  accessTokenDates: {
    github: { type: Date },
  },
  externalIDs: {
    github: { type: String, index: true },
  },
  username: {
    type: String,
    index: { unique: true },
  },
  notificationEmail: { type: String },
  emailPromptNever: { type: Boolean, default: false },
  // Last GitHub email lookup that found no usable address; skips repeats at sign-in.
  emailLookupEmptyAt: { type: Date },
  // Last repository expiration email; owners get at most one a week.
  repositoryDigestSentAt: { type: Date, select: false },
  accessAlertAfter: { type: Date, select: false },
  accessAlertResetRevision: { type: Number, select: false },
  accessAlertResetUntil: { type: Date, select: false },
  accessAlertFenceRevision: { type: Number, select: false },
  accessAlertDeactivations: { type: [String], default: undefined, select: false },
  accessAlertDispatches: { type: Schema.Types.Mixed, select: false },
  emails: [
    {
      email: { type: String },
      default: Boolean,
    },
  ],
  isAdmin: { type: Boolean, default: false },
  apiTokens: [
    {
      tokenHash: { type: String, index: true },
      name: { type: String },
      createdAt: { type: Date, default: Date.now },
      lastUsedAt: { type: Date },
      scope: { type: String, enum: ["repository-maintenance"] },
      repoIds: { type: [String], default: undefined },
      expiresAt: { type: Date },
    },
  ],
  photo: String,
  projectNames: { type: Map, of: String },
  repositories: [
    {
      type: String,
      ref: "Repository",
    },
  ],
  default: {
    terms: [String],
    options: {
      expirationMode: { type: String },
      update: Boolean,
      image: Boolean,
      pdf: Boolean,
      notebook: Boolean,
      link: Boolean,
      page: { type: String },
    },
  },
  status: {
    type: String,
    default: "active",
  },
  dateOfEntry: {
    type: Date,
    default: Date.now,
  },
});

UserSchema.index({ dateOfEntry: 1 });

export default UserSchema;
