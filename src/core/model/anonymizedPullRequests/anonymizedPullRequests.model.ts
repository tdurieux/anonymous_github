import "../mongoose-options";
import { model } from "mongoose";

import AnonymizedPullRequestSchema from "./anonymizedPullRequests.schema";
import { IAnonymizedPullRequest, IAnonymizedPullRequestModel } from "./anonymizedPullRequests.types";

const AnonymizedPullRequestModel = model<IAnonymizedPullRequest, IAnonymizedPullRequestModel>(
  "AnonymizedPullRequest",
  AnonymizedPullRequestSchema
);

export default AnonymizedPullRequestModel;
