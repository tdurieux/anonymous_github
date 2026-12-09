import { Document, Model } from "mongoose";

export interface IUser {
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
  lastUpdated?: Date;
}

export interface IUserDocument extends IUser, Document {
  /** String form of `_id` (Mongoose virtual, untyped on bare Document since v9). */
  id: string;
  setLastUpdated: (this: IUserDocument) => Promise<void>;
}
export interface IUserModel extends Model<IUserDocument> {}
