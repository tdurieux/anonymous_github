import { HydratedDocument, Model } from "mongoose";

export interface IDailyStats {
  date: Date;
  nbRepositories: number;
  nbUsers: number;
  nbPageViews: number;
  nbPullRequests: number;
}

/** A hydrated DailyStats document (`_id`, the `id` virtual and document methods). */
export type IDailyStatsDocument = HydratedDocument<IDailyStats>;
export type IDailyStatsModel = Model<IDailyStats>;
