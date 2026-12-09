import "../mongoose-options";
import { model } from "mongoose";

import { IConference, IConferenceModel } from "./conferences.types";
import ConferenceSchema from "./conferences.schema";

const ConferenceModel = model<IConference, IConferenceModel>(
  "Conference",
  ConferenceSchema
);

export default ConferenceModel;
