import "../mongoose-options";
import { model } from "mongoose";

import { IDailyStats, IDailyStatsModel } from "./dailyStats.types";
import DailyStatsSchema from "./dailyStats.schema";

const DailyStatsModel = model<IDailyStats, IDailyStatsModel>(
  "DailyStats",
  DailyStatsSchema
);

export default DailyStatsModel;
