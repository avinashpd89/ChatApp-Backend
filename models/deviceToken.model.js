import mongoose from "mongoose";

const deviceTokenSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        token: {
            type: String,
            required: true,
        },
        platform: {
            type: String,
            enum: ["android", "ios", "web"],
            default: "android",
        },
    },
    { timestamps: true, collection: "devicetokens" }
);

deviceTokenSchema.index({ token: 1 }, { unique: true });

const DeviceToken = mongoose.model("DeviceToken", deviceTokenSchema);

export default DeviceToken;
