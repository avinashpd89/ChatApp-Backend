import Subscription from "../models/subscription.model.js";
import DeviceToken from "../models/deviceToken.model.js";

export const subscribeToPush = async (req, res) => {
    try {
        const { subscription } = req.body;
        const userId = req.user._id;

        if (!subscription || !subscription.endpoint || !subscription.keys) {
            return res.status(400).json({ error: "Invalid subscription object" });
        }

        const newSubscription = await Subscription.findOneAndUpdate(
            { endpoint: subscription.endpoint },
            {
                userId: userId,
                endpoint: subscription.endpoint,
                keys: subscription.keys
            },
            { upsert: true, new: true }
        );

        console.log("Subscription saved/updated successfully in pushsubscriptions collection");

        res.status(201).json({ message: "Subscribed to push notifications", subscription: newSubscription });

    } catch (error) {
        console.log("Error in subscribeToPush", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const registerDeviceToken = async (req, res) => {
    try {
        const { token, platform } = req.body;
        const userId = req.user._id;

        if (!token || typeof token !== "string") {
            return res.status(400).json({ error: "Valid FCM token is required" });
        }

        const validPlatform = ["android", "ios", "web"].includes(platform) ? platform : "android";

        const deviceToken = await DeviceToken.findOneAndUpdate(
            { token },
            { userId, token, platform: validPlatform },
            { upsert: true, new: true }
        );

        res.status(201).json({
            message: "Device registered for push notifications",
            deviceToken,
        });
    } catch (error) {
        console.log("Error in registerDeviceToken", error);
        res.status(500).json({ error: "Internal server error" });
    }
};

export const unregisterDeviceToken = async (req, res) => {
    try {
        const { token } = req.body;

        if (!token || typeof token !== "string") {
            return res.status(400).json({ error: "Valid FCM token is required" });
        }

        await DeviceToken.deleteOne({ token, userId: req.user._id });
        res.status(200).json({ message: "Device unregistered from push notifications" });
    } catch (error) {
        console.log("Error in unregisterDeviceToken", error);
        res.status(500).json({ error: "Internal server error" });
    }
};
