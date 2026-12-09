import { HydratedDocument, Model } from "mongoose";

export interface IRepository {
  dateOfEntry?: Date;
  externalId: string;
  name: string;
  url?: string;
  source: "github";
  size?: number;
  defaultBranch?: string;
  status?: string;
  hasPage: boolean;
  /** GitHub visibility, refreshed each time the metadata is fetched. */
  private?: boolean;
  pageSource?: {
    branch: string;
    path: string;
  };
  branches?: {
    name: string;
    commit: string;
    readme?: string;
  }[];
}

/** A hydrated Repository document (`_id`, the `id` virtual and document methods). */
export type IRepositoryDocument = HydratedDocument<IRepository>;
export type IRepositoryModel = Model<IRepository>;
