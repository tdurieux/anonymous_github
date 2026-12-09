import { OwnerAlertClaim } from "../owner-alert-claim.types";
import { RepositoryAccess } from "../../repository-access.types";
import { HydratedDocument, Model, Types } from "mongoose";
import { RepositoryStatus } from "../../types";

export interface IAnonymizedPullRequest extends OwnerAlertClaim {
  dateOfEntry?: Date;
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
  owner: Types.ObjectId;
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

/** A hydrated AnonymizedPullRequest document (`_id`, the `id` virtual and document methods). */
export type IAnonymizedPullRequestDocument = HydratedDocument<IAnonymizedPullRequest>;
export type IAnonymizedPullRequestModel = Model<IAnonymizedPullRequest>;
