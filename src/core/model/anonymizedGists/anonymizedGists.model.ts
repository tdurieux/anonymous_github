import "../mongoose-options";
import { model } from "mongoose";

import AnonymizedGistSchema from "./anonymizedGists.schema";
import { IAnonymizedGist, IAnonymizedGistModel } from "./anonymizedGists.types";

const AnonymizedGistModel = model<IAnonymizedGist, IAnonymizedGistModel>(
  "AnonymizedGist",
  AnonymizedGistSchema
);

export default AnonymizedGistModel;
