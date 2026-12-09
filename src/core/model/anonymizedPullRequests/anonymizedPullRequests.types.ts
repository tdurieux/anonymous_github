import { RepositoryAccess } from "../../repository-access.types";
import { Document, Model } from "mongoose";
import { RepositoryStatus } from "../../types";

export interface IAnonymizedPullRequest {
  pullRequestId: string;
  status?: RepositoryStatus;
  statusMessage?: string;
  statusDate: Date;
  anonymizeDate: Date;
  source: {
    pullRequestId: number;
    repositoryFullName: string;
    accessToken?: string;
  };
  owner: string;
  githubAccess?: RepositoryAccess;
  conference: string;
  options: {
    terms: string[];
    expirationMode: "never" | "redirect" | "remove";
    expirationDate?: Date;
    update: boolean;
    image: boolean;
    link: boolean;
    title: boolean;
    body: boolean;
    comments: boolean;
    diff: boolean;
    origin: boolean;
    username: boolean;
    date: boolean;
  };
  pageView: number;
  lastView: Date;
  pullRequest: {
    diff: string;
    title: string;
    body: string;
    creationDate: Date;
    updatedDate: Date;
    draft?: boolean;
    merged?: boolean;
    mergedDate?: Date;
    state?: string;
    baseRepositoryFullName?: string;
    headRepositoryFullName?: string;
    author?: string;
    baseRef?: string;
    headRef?: string;
    commits?: {
      message: string;
      author: string;
      date?: Date;
    }[];
    reviewComments?: {
      commentId: number;
      inReplyTo?: number;
      path: string;
      line?: number;
      side?: "LEFT" | "RIGHT";
      body: string;
      author: string;
      creationDate: Date;
      updatedDate: Date;
    }[];
    comments?: {
      body: string;
      creationDate: Date;
      updatedDate: Date;
      author: string;
    }[];
  };
}

export interface IAnonymizedPullRequestDocument
  extends IAnonymizedPullRequest,
    Document {
  /** String form of `_id` (Mongoose virtual, untyped on bare Document since v9). */
  id: string;
  setLastUpdated: (this: IAnonymizedPullRequestDocument) => Promise<void>;
}
export interface IAnonymizedPullRequestModel
  extends Model<IAnonymizedPullRequestDocument> {}
