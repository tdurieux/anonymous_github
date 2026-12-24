import { OwnerAlertClaim } from "../owner-alert-claim.types";
import { RepositoryAccess } from "../../repository-access.types";
import { HydratedDocument, Model, Types } from "mongoose";
import { RepositoryStatus } from "../../types";

export interface IAnonymizedRepository extends OwnerAlertClaim {
  dateOfEntry?: Date;
  /** Expiration date an expiration email was already claimed for. */
  expirationEmailClaimedFor?: Date;
  expirationWarningClaimedFor?: Date;
  billingNeverWarningClaimedFor?: Date;
  /** Bumped inside review-consent transactions to serialize them. */
  reviewConsentRevision?: number;
  /** Lease held by the worker refreshing this repository. */
  refreshToken?: string;
  refreshUntil?: Date;
  /** Lease held by the worker cleaning up this repository. */
  cleanupToken?: string;
  cleanupUntil?: Date;
  /** Legacy OAuth token storage, cleared on credential migration. */
  accessToken?: string;
  billingManaged?: boolean;
  billingNeverExpiresUntil?: Date;
  repoId: string;
  status?: RepositoryStatus;
  statusMessage?: string;
  statusDate: Date;
  progressDate?: Date;
  archivedAt?: Date;
  archiveReason?: string;
  archiveCachePending?: boolean;
  anonymizeDate: Date;
  settingsSavedAt?: Date;
  publishedAt?: Date;
  source: {
    type: "GitHubDownload" | "GitHubStream" | "Zip";
    branch?: string;
    commit?: string;
    commitDate?: Date;
    repositoryId?: string;
    repositoryName?: string;
    accessToken?: string;
  };
  owner: Types.ObjectId;
  githubAccess?: RepositoryAccess;
  coauthors?: {
    username: string;
    githubId?: string;
    photo?: string;
    addedAt?: Date;
  }[];
  treeGeneration?: string;
  stagedFileTrees?: { generation: string; until: Date }[];
  retiredTreeGenerations?: string[];
  retiredPathIndexKeys?: string[];
  retiredContentPrefixes?: string[];
  legacyContentCleanupPending?: boolean;
  contentCacheVersion?: number;
  contentCacheRevision?: string;
  emptyTreeGeneration?: string;
  fileMetadataRevision?: string;
  pathIndexKey?: string;
  pathIndexBuiltAt?: Date;
  truncatedFolders: string[];
  conference: string;
  options: {
    terms: string[];
    /** Glob patterns of files whose content skips term redaction (#941). */
    preserveFiles?: string[];
    expirationMode: "never" | "redirect" | "remove";
    expirationDate?: Date;
    update: boolean;
    image: boolean;
    pdf: boolean;
    notebook: boolean;
    link: boolean;
    page: boolean;
    pageSource?: {
      branch: string;
      path: string;
    };
  };
  pageView: number;
  lastView: Date;
  sizeComputedAt?: Date;
  size: {
    storage: number;
    file: number;
  };
  isReseted: boolean;
}

/** A hydrated AnonymizedRepository document (`_id`, the `id` virtual and document methods). */
export type IAnonymizedRepositoryDocument = HydratedDocument<IAnonymizedRepository>;
export type IAnonymizedRepositoryModel = Model<IAnonymizedRepository>;
