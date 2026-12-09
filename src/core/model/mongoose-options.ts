import mongoose from "mongoose";

// Mongoose 9 rejects update pipelines (`updateOne(filter, [{ $set: ... }])`)
// unless opted in. Several atomic writes rely on them (quotas, owner alerts),
// so keep the pre-9 behavior. Imported by every module that registers a model
// so the server, scripts and tests all get it.
mongoose.set("updatePipeline", true);
