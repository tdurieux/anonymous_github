import { HydratedDocument, Model } from "mongoose";

export interface UpstreamFile {
  organization: string;
  repoName: string;
  commit: string;
  path: string;
}

export interface IFile {
  /** Internal source metadata, never returned by the public tree API. */
  upstream?: UpstreamFile;
  submodule?: "included" | "unsupported" | "unavailable" | "limit" | "nested";
  /** Git symbolic link (mode 120000): its content is the target path. */
  symlink?: boolean;
  name: string;
  path: string;
  repoId: string;
  treeGeneration?: string;
  treeStaged?: boolean;
  metadataPending?: boolean;
  sha?: string;
  size?: number;
}

/** Instance methods defined on FileSchema. */
export interface IFileMethods {
  toString(): string;
}
/** A hydrated File document (`_id`, the `id` virtual and document methods). */
export type IFileDocument = HydratedDocument<IFile, IFileMethods>;
export type IFileModel = Model<IFile, object, IFileMethods>;
