import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import webpush from "web-push";
import Subscription from "../models/subscription.model.js";
import DeviceToken from "../models/deviceToken.model.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let firebaseApp = null;
let firebaseWarningLogged = false;
let webPushConfigured = false;

const initWebPush = () => {
    if (webPushConfigured) return true;
    const email = process.env.WEB_PUSH_EMAIL;
    const pub = process.env.VAPID_PUBLIC_KEY;
    const priv = process.env.VAPID_PRIVATE_KEY;
    if (!email || !pub || !priv) {
        return false;
    }
    try {
        webpush.setVapidDetails(email, pub, priv);
        webPushConfigured = true;
        return true;
    } catch (err) {
        console.log("Failed to configure web-push VAPID details:", err.message);
        return false;
    }
};

const initFirebase = () => {
    if (firebaseApp) return true;
    const existingApps = getApps();
    if (existingApps.length > 0) {
        firebaseApp = existingApps[0];
        return true;
    }

    try {
        let credential = null;

        if (
            process.env.FIREBASE_PROJECT_ID &&
            process.env.FIREBASE_CLIENT_EMAIL &&
            process.env.FIREBASE_PRIVATE_KEY
        ) {
            credential = cert({
                projectId: process.env.FIREBASE_PROJECT_ID,
                clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
                privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
            });
        } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
            const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            credential = cert(serviceAccount);
        } else if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
            const resolvedPath = path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
            if (fs.existsSync(resolvedPath)) {
                const serviceAccount = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
                credential = cert(serviceAccount);
            } else if (!firebaseWarningLogged) {
                console.warn(`FCM disabled: service account file not found at ${resolvedPath}`);
                firebaseWarningLogged = true;
            }
        } else {
            const defaultPath = path.resolve(__dirname, "..", "firebase-service-account.json");
            if (fs.existsSync(defaultPath)) {
                const serviceAccount = JSON.parse(fs.readFileSync(defaultPath, "utf8"));
                credential = cert(serviceAccount);
            } else if (!firebaseWarningLogged) {
                console.warn(
                    "FCM disabled: set FIREBASE_SERVICE_ACCOUNT_PATH (or FIREBASE_SERVICE_ACCOUNT_JSON) in .env, or place firebase-service-account.json in ChatAppBackend/"
                );
                firebaseWarningLogged = true;
            }
        }

        if (!credential) return false;

        firebaseApp = initializeApp({ credential });
        console.log("Firebase Admin SDK initialized for FCM");
        return true;
    } catch (err) {
        console.error("Failed to initialize Firebase Admin SDK:", err.message);
        firebaseWarningLogged = true;
        return false;
    }
};

const FRONTEND_URL = (
    process.env.FRONTEND_URL || "https://chatappreact-1x9r.onrender.com"
).replace(/\/+$/, "");

const resolveNotificationUrl = (rawUrl) => {
    const target = rawUrl || "/";
    if (/^https?:\/\//i.test(target)) {
        return target;
    }
    const pathWithQuery = target.startsWith("/") ? target : `/${target}`;
    return `${FRONTEND_URL}${pathWithQuery}`;
};

const toStringMap = (obj = {}) => {
    const result = {};
    for (const [key, value] of Object.entries(obj)) {
        if (value !== undefined && value !== null) {
            result[key] = String(value);
        }
    }
    return result;
};

/**
 * Send a push notification to both Web Push subscriptions and FCM mobile tokens for a user.
 * @param {string|object} userId
 * @param {object} options
 * @param {string} options.title
 * @param {string} options.body
 * @param {string} [options.icon]
 * @param {string} [options.badge]
 * @param {string} [options.tag]
 * @param {string} [options.type] - 'message' | 'call' | 'group-call'
 * @param {object} [options.data] - Extra payload data (url, chatId, callType, callerId, callerName, roomId)
 */
export const sendPushToUser = async (userId, options) => {
    const {
        title,
        body,
        icon = "/vite.svg",
        badge = "/vite.svg",
        tag,
        type = "message",
        data = {},
    } = options;

    const isCall = type === "call" || type === "group-call";

    const tasks = [];

    // 1. Web Push (browsers)
    if (initWebPush()) {
        tasks.push(
            (async () => {
                try {
                    const subscriptions = await Subscription.find({ userId });
                    if (subscriptions.length === 0) return;

                    const webPayload = JSON.stringify({
                        title,
                        body,
                        icon,
                        badge,
                        tag: tag || (isCall ? `call-${data.callerId || data.roomId || userId}` : String(userId)),
                        type,
                        requireInteraction: isCall,
                        data: {
                            url: resolveNotificationUrl(data.url),
                            chatId: data.chatId,
                            type,
                            callType: data.callType,
                            callerId: data.callerId,
                            callerName: data.callerName,
                            roomId: data.roomId,
                        },
                    });

                    await Promise.all(
                        subscriptions.map(async (subscription) => {
                            try {
                                const pushSubscription = {
                                    endpoint: subscription.endpoint,
                                    keys: {
                                        p256dh: subscription.keys.p256dh,
                                        auth: subscription.keys.auth,
                                    },
                                };
                                await webpush.sendNotification(pushSubscription, webPayload, {
                                    urgency: isCall ? "high" : "normal",
                                    TTL: isCall ? 60 : 86400,
                                });
                            } catch (err) {
                                console.log(
                                    "Error sending web push to",
                                    String(userId),
                                    `[${err.statusCode || "?"}]`,
                                    err.message,
                                    err.body || ""
                                );
                                if (
                                    err.statusCode === 403 ||
                                    err.statusCode === 404 ||
                                    err.statusCode === 410
                                ) {
                                    await Subscription.deleteOne({ _id: subscription._id });
                                    console.log("Removed stale web push subscription:", subscription._id);
                                }
                            }
                        })
                    );
                } catch (err) {
                    console.log("Error fetching web subscriptions for", String(userId), err.message);
                }
            })()
        );
    }

    // 2. Firebase Cloud Messaging (Android / iOS)
    if (initFirebase()) {
        tasks.push(
            (async () => {
                try {
                    const devices = await DeviceToken.find({ userId });
                    if (devices.length === 0) return;

                    const tokens = devices.map((d) => d.token);
                    // For calls, send a data-only high-priority message so Android always wakes
                    // setBackgroundMessageHandler (even when app is closed) to display the Notifee
                    // full-screen incoming call UI with Answer / Decline buttons.
                    // For messages, include both notification and data targeting the HIGH-importance
                    // "messages" channel so heads-up banners appear even if the OS restricts background JS.
                    const fcmMessage = {
                        tokens,
                        ...(isCall
                            ? {}
                            : {
                                  notification: {
                                      title: String(title || "ChatApp"),
                                      body: String(body || ""),
                                  },
                              }),
                        data: toStringMap({
                            ...data,
                            type,
                            title: String(title || (isCall ? "Incoming call" : "ChatApp")),
                            body: String(body || ""),
                        }),
                        android: {
                            priority: "high",
                            ttl: isCall ? 60 * 1000 : 24 * 60 * 60 * 1000,
                            ...(isCall
                                ? {}
                                : {
                                      notification: {
                                          channelId: "messages",
                                          priority: "max",
                                          defaultSound: true,
                                          defaultVibrateTimings: true,
                                          visibility: "public",
                                          tag: tag || undefined,
                                      },
                                  }),
                        },
                        apns: {
                            headers: {
                                "apns-priority": "10",
                            },
                            payload: {
                                aps: {
                                    alert: {
                                        title: String(title || "ChatApp"),
                                        body: String(body || ""),
                                    },
                                    sound: "default",
                                    "content-available": 1,
                                },
                            },
                        },
                    };

                    const response = await getMessaging(firebaseApp).sendEachForMulticast(fcmMessage);
                    console.log(
                        `FCM sent to ${String(userId)}: ${response.successCount}/${tokens.length} succeeded`
                    );

                    const staleTokens = [];
                    response.responses.forEach((resp, idx) => {
                        if (!resp.success) {
                            const code = resp.error?.code;
                            console.log("FCM send error:", code, resp.error?.message);
                            if (
                                code === "messaging/registration-token-not-registered" ||
                                code === "messaging/invalid-registration-token"
                            ) {
                                staleTokens.push(tokens[idx]);
                            }
                        }
                    });

                    if (staleTokens.length > 0) {
                        await DeviceToken.deleteMany({ token: { $in: staleTokens } });
                    }
                } catch (err) {
                    console.log("Error sending FCM push to", String(userId), err.message);
                }
            })()
        );
    }

    await Promise.all(tasks);
};
