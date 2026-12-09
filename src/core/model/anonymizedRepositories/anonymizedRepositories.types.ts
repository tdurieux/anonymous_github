import { RepositoryAccess } from "../../repository-access.types";
import { Document, Model } from "mongoose";
import { RepositoryStatus } from "../../types";

export interface IAnonymizedRepository {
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
  owner: string;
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

export interface IAnonymizedRepositoryDocument
  extends IAnonymizedRepository,
    Document {
  /** String form of `_id` (Mongoose virtual, untyped on bare Document since v9). */
  id: string;
  setLastUpdated: (this: IAnonymizedRepositoryDocument) => Promise<void>;
}
export interface IAnonymizedRepositoryModel
  extends Model<IAnonymizedRepositoryDocument> {}
