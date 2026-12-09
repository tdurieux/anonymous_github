import { HydratedDocument, Model, Types } from "mongoose";
import { ConferenceStatus } from "../../types";

export interface IConference {
  dateOfEntry?: Date;
  name: string;
  conferenceID: string;
  startDate: Date;
  endDate: Date;
  url: string;
  status: ConferenceStatus;
  owners: Types.ObjectId[];
  repositories: {
    id: string;
    addDate: Date;
    removeDate?: Date;
  }[];
  options: {
    expirationMode: "never" | "redirect" | "remove";
    expirationDate?: Date;
    update: boolean;
    image: boolean;
    pdf: boolean;
    notebook: boolean;
    link: boolean;
    page: boolean;
  };
  plan: {
    planID: string;
    pricePerRepository: number;
    quota: {
      repository: number;
      size: number;
      file: number;
    };
  };
  billing?: {
    name: string;
    email: string;
    address: string;
    address2?: string;
    city: string;
    zip: string;
    country: string;
    vat?: string;
  };
}

/** A hydrated Conference document (`_id`, the `id` virtual and document methods). */
export type IConferenceDocument = HydratedDocument<IConference>;
export type IConferenceModel = Model<IConference>;
