import { HydratedDocument, Model } from "mongoose";

export interface IUser {
  /** Bumped inside review-consent transactions to serialize them. */
  reviewConsentRevision?: number;
  /** Owner access-alert state (select: false), see owner-notifications.ts. */
  accessAlertAfter?: Date;
  accessAlertResetRevision?: number;
  accessAlertResetUntil?: Date;
  accessAlertFenceRevision?: number;
  accessAlertDeactivations?: string[];
  accessAlertDispatches?: Record<string, unknown>;
  /** Legacy storage, read only when CREDENTIAL_LEGACY_READS is enabled. */
  accessTokens?: {
    github: string;
  };
  accessTokenDates?: {
    github: Date;
  };
  externalIDs: {
    github: string;
  };
  username: string;
  isAdmin: boolean;
  apiTokens?: {
    _id?: string;
    tokenHash: string;
    name?: string;
    createdAt?: Date;
    lastUsedAt?: Date;
    scope?: "repository-maintenance";
    repoIds?: string[];
    expiresAt?: Date;
  }[];
  notificationEmail?: string;
  emailPromptNever?: boolean;
  emailLookupEmptyAt?: Date;
  repositoryDigestSentAt?: Date;
  emails: {
    email: string;
    default: boolean;
  }[];
  photo?: string;
  projectNames?: Map<string, string>;

  repositories?: string[];
  default?: {
    terms: string[];
    options: {
      expirationMode: "never" | "redirect" | "";
      update: boolean;
      image: boolean;
      pdf: boolean;
      notebook: boolean;
      link: boolean;
      page: string | null;
    };
  };
  status?: "active" | "removed" | "banned";
  dateOfEntry?: Date;
}

/** A hydrated User document (`_id`, the `id` virtual and document methods). */
export type IUserDocument = HydratedDocument<IUser>;
export type IUserModel = Model<IUser>;
