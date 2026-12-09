import "../mongoose-options";
import { model } from "mongoose";

import { IUser, IUserModel } from "./users.types";
import UserSchema from "./users.schema";

const UserModel = model<IUser, IUserModel>("user", UserSchema);

export default UserModel;
