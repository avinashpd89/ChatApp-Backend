
import "dotenv/config";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import cookieParser from "cookie-parser";
import path from "path";
import fs from "fs";

import userRoute from "./routes/user.route.js";
import messageRoute from "./routes/message.route.js";
import notificationRoute from "./routes/notification.route.js";
import { app, server as socketServer } from "./SocketIO/server.js";


// middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(cookieParser());
app.use(cors({
    origin: true,
    credentials: true,
}));

app.use("/api/user", userRoute);
app.use("/api/message", messageRoute);
app.use("/api/notifications", notificationRoute);

// code for deployment
if (process.env.NODE_ENV === "production") {
    const dirPath = path.resolve();
    const frontendDist = path.resolve(dirPath, "./Frontend/dist");
    const indexHtml = path.resolve(frontendDist, "index.html");

    if (fs.existsSync(indexHtml)) {
        app.use(express.static(frontendDist));
        app.get("*", (req, res) => {
            res.sendFile(indexHtml);
        });
    } else {
        app.get("/", (req, res) => {
            res.status(200).json({ status: "ok", message: "ChatApp Backend is running" });
        });
    }
}

mongoose
    .connect(process.env.MONGODB_URI)
    .then(() => {
        console.log("DB Connection Successful");
    })
    .catch((err) => {
        console.log(err.message);
    });

const PORT = process.env.PORT || 4001;
const server = socketServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server Started on Port ${PORT}`);
}); 