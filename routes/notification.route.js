import express from "express";
import {
    subscribeToPush,
    registerDeviceToken,
    unregisterDeviceToken,
} from "../controller/notification.controller.js";
import secureRoute from "../middleware/secureRoute.js";

const router = express.Router();

router.post("/subscribe", secureRoute, subscribeToPush);
router.post("/register-device", secureRoute, registerDeviceToken);
router.delete("/unregister-device", secureRoute, unregisterDeviceToken);

export default router;
