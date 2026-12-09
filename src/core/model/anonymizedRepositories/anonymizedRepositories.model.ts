import "../mongoose-options";
import { model } from "mongoose";

import { IAnonymizedRepository, IAnonymizedRepositoryModel } from "./anonymizedRepositories.types";
import AnonymizedRepositorySchema from "./anonymizedRepositories.schema";

const AnonymizedRepositoryModel = model<IAnonymizedRepository, IAnonymizedRepositoryModel>(
  "AnonymizedRepository",
  AnonymizedRepositorySchema
);

export default AnonymizedRepositoryModel;
