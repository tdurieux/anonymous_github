import "../mongoose-options";
import { model } from "mongoose";

import { IRepository, IRepositoryModel } from "./repositories.types";
import RepositorySchema from "./repositories.schema";

const RepositoryModel = model<IRepository, IRepositoryModel>(
  "Repository",
  RepositorySchema
);

export default RepositoryModel;
