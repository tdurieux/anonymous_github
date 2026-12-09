import "../mongoose-options";
import { model } from "mongoose";

import { IFile, IFileModel } from "./files.types";
import FileSchema from "./files.schema";

const FileModel = model<IFile, IFileModel>("File", FileSchema);
export default FileModel;
