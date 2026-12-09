import { IAnonymizedPullRequest } from "./anonymizedPullRequests.types";
import { ownerAlertLifecycle } from "../owner-alert-lifecycle.schema";
import { repositoryAccessSchema } from "../repository-access.schema";
import { Schema } from "mongoose";

const AnonymizedPullRequestSchema = new Schema<IAnonymizedPullRequest>({
  accessAlertGeneration: { type: String, select: false },
  accessAlertClaimedAt: { type: Date, select: false },
  accessAlertAttemptId: { type: String, select: false },
  accessAlertClaimRevision: { type: Number, select: false },
  pullRequestId: {
    type: String,
    index: { unique: true },
  },
  status: {
    type: String,
    default: "preparing",
  },
  statusDate: Date,
  statusMessage: String,
  anonymizeDate: Date,
  lastView: Date,
  pageView: Number,
  owner: { type: Schema.Types.ObjectId, index: true },
  githubAccess: { type: repositoryAccessSchema, default: undefined },
  conference: String,
  source: {
    pullRequestId: Number,
    repositoryFullName: String,
    accessToken: { type: String, select: false },
  },
  options: {
    terms: [String],
    expirationMode: { type: String },
    expirationDate: Date,
    update: Boolean,
    image: Boolean,
    link: Boolean,
    title: Boolean,
    body: Boolean,
    comments: Boolean,
    diff: Boolean,
    origin: Boolean,
    username: Boolean,
    date: Boolean,
  },
  dateOfEntry: {
    type: Date,
    default: Date.now,
  },
  pullRequest: {
    diff: String,
    title: String,
    body: String,
    creationDate: Date,
    updatedDate: Date,
    draft: Boolean,
    merged: Boolean,
    mergedDate: Date,
    state: String,
    baseRepositoryFullName: String,
    headRepositoryFullName: String,
    author: String,
    baseRef: String,
    headRef: String,
    commits: [
      {
        _id: false,
        message: String,
        author: String,
        date: Date,
      },
    ],
    reviewComments: [
      {
        _id: false,
        commentId: Number,
        inReplyTo: Number,
        path: String,
        line: Number,
        /** LEFT: a removed line (old numbering); RIGHT: an added or context line. */
        side: String,
        body: String,
        author: String,
        creationDate: Date,
        updatedDate: Date,
      },
    ],
    comments: [
      {
        body: String,
        creationDate: Date,
        updatedDate: Date,
        author: String,
      },
    ],
  },
});

AnonymizedPullRequestSchema.index({ status: 1, "options.expirationDate": 1 });

AnonymizedPullRequestSchema.plugin(ownerAlertLifecycle);

export default AnonymizedPullRequestSchema;
