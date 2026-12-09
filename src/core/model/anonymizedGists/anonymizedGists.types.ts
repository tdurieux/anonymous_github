import { OwnerAlertClaim } from "../owner-alert-claim.types";
import { HydratedDocument, Model, Types } from "mongoose";
import { RepositoryStatus } from "../../types";

export interface IAnonymizedGist extends OwnerAlertClaim {
  dateOfEntry?: Date;
  gistId: string;
  status?: RepositoryStatus;
  statusMessage?: string;
  statusDate: Date;
  anonymizeDate: Date;
  source: {
    gistId: string;
    accessToken?: string;
  };
  owner: Types.ObjectId;
  conference: string;
  options: {
    terms: string[];
    expirationMode: "never" | "redirect" | "remove";
    expirationDate?: Date;
    update: boolean;
    image: boolean;
    link: boolean;
    title: boolean;
    body: boolean;
    comments: boolean;
    content: boolean;
    origin: boolean;
    username: boolean;
    date: boolean;
  };
  pageView: number;
  lastView: Date;
  gist: {
    description: string;
    isPublic?: boolean;
    creationDate: Date;
    updatedDate: Date;
    ownerLogin?: string;
    files?: {
      filename: string;
      content: string;
      language?: string;
      size?: number;
      type?: string;
      encoding?: "base64";
      tooLarge?: boolean;
    }[];
    comments?: {
      body: string;
      creationDate: Date;
      updatedDate: Date;
      author: string;
    }[];
  };
}

/** A hydrated AnonymizedGist document (`_id`, the `id` virtual and document methods). */
export type IAnonymizedGistDocument = HydratedDocument<IAnonymizedGist>;
export type IAnonymizedGistModel = Model<IAnonymizedGist>;
