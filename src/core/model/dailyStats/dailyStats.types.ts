import { Document, Model } from "mongoose";

export interface IDailyStats {
  date: Date;
  nbRepositories: number;
  nbUsers: number;
  nbPageViews: number;
  nbPullRequests: number;
}

export interface IDailyStatsDocument extends IDailyStats, Document {
  /** String form of `_id` (Mongoose virtual, untyped on bare Document since v9). */
  id: string;
}
export interface IDailyStatsModel extends Model<IDailyStatsDocument> {}
