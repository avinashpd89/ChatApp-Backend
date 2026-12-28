import { Server } from "socket.io";
import http from "http";
import express from "express";
import { sendPushToUser } from "../utils/pushService.js";

const app = express();

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"],
        credentials: false,
    }
});

// realtime message
export const getReceiverSocketId = (receiverId) => {
    return users[receiverId] ? users[receiverId][0] : null;
}

export const getReceiverSocketIds = (receiverId) => {
    return users[receiverId] ? [...users[receiverId]] : [];
}

const users = {}
// Track active group calls: { roomId: [{ socketId, userId, name }] }
const groupCalls = {}
const MAX_CALL_PARTICIPANTS = 6;

// used to listen events on server side.
io.on("connection", (socket) => {
    console.log("a user connected", socket.id);
    const userId = socket.handshake.query.userId;
    if (userId) {
        if (!users[userId]) {
            users[userId] = [];
        }
        if (!users[userId].includes(socket.id)) {
            users[userId].push(socket.id);
        }
        console.log("User connected:", userId, "Sockets:", users[userId]);
    }
    // used to send the events to all connected users
    io.emit("getOnlineUsers", Object.keys(users));

    socket.on("callUser", (data) => {
        console.log("Server received callUser event:", data.from, "calling", data.userToCall);
        const { userToCall, signalData, from, name, callType, profilepic } = data;
        if (users[userToCall]) {
            console.log("Target user found, emitting callUser to:", users[userToCall], "Type:", callType);
            io.to(users[userToCall]).emit("callUser", { signal: signalData, from, name, callType, profilepic });
        } else {
            console.log("Target user NOT found in users list:", userToCall);
            console.log("Current online users:", Object.keys(users));
        }

        // Send push notification (Web Push + FCM) so phone and backgrounded web tabs get alerted
        const typeLabel = callType === "video" ? "video" : "voice";
        sendPushToUser(userToCall, {
            title: name ? `Incoming ${typeLabel} call` : "Incoming call",
            body: name ? `${name} is calling you...` : `Incoming ${typeLabel} call`,
            icon: profilepic || "/vite.svg",
            badge: "/vite.svg",
            tag: `call-${from}`,
            type: "call",
            data: {
                url: `/?call=incoming&from=${from}`,
                callType: callType || "audio",
                callerId: from,
                callerName: name || "Unknown",
            },
        }).catch((err) => {
            console.log("Error sending call push notification:", err.message);
        });
    });

    socket.on("answerCall", (data) => {
        console.log("Server received answerCall event to:", data.to);
        const target = users[data.to] ? users[data.to] : data.to;
        io.to(target).emit("callAccepted", data.signal);
    });

    socket.on("rejectCall", (data) => {
        console.log("Server received rejectCall event to:", data.to);
        const target = users[data.to] ? users[data.to] : data.to;
        io.to(target).emit("callRejected");
    });

    socket.on("endCall", (data) => {
        console.log("Server received endCall event to:", data.to);
        let targetSocketId = data.to;
        if (users[data.to]) {
            targetSocketId = users[data.to];
        }
        io.to(targetSocketId).emit("callEnded");
    });

    socket.on("start-group-call", (data) => {
        const { roomId, userId, name, callType, members } = data;
        console.log(`User ${name} (${userId}) starting group call in room ${roomId}, type: ${callType}`);

        // Initialize room if it doesn't exist
        if (!groupCalls[roomId]) {
            groupCalls[roomId] = [];
        }

        // Add initiator to room if not already present
        const isAlreadyInRoom = groupCalls[roomId].some(p => p.socketId === socket.id);
        if (!isAlreadyInRoom) {
            groupCalls[roomId].push({ socketId: socket.id, userId, name });
        }

        socket.join(roomId);

        // Notify all group members about the call (socket + push notifications)
        if (members && Array.isArray(members)) {
            const typeLabel = callType === "video" ? "video" : "voice";
            members.forEach(memberId => {
                // Don't signal self
                if (memberId !== userId) {
                    if (users[memberId]) {
                        io.to(users[memberId]).emit("group-call-invitation", {
                            roomId,
                            callType,
                            callerName: name,
                            callerId: userId,
                            participants: groupCalls[roomId] // Send current participants (initiator)
                        });
                    }

                    sendPushToUser(memberId, {
                        title: `Incoming group ${typeLabel} call`,
                        body: `${name || "Someone"} started a group ${typeLabel} call`,
                        icon: "/vite.svg",
                        badge: "/vite.svg",
                        tag: `group-call-${roomId}`,
                        type: "group-call",
                        data: {
                            url: `/?conversation=${roomId}`,
                            roomId,
                            chatId: roomId,
                            callType: callType || "audio",
                            callerId: userId,
                            callerName: name || "Unknown",
                        },
                    }).catch((err) => {
                        console.log("Error sending group call push notification:", err.message);
                    });
                }
            });
        }
    });

    socket.on("join-group-call", (data) => {
        const { roomId, userId, name } = data;
        console.log(`User ${name} (${userId}) joining group call room ${roomId}`);

        if (!groupCalls[roomId]) {
            groupCalls[roomId] = [];
        }

        // Check if user is already in the room to avoid duplicates
        const existingParticipantIndex = groupCalls[roomId].findIndex(p => p.socketId === socket.id);
        if (existingParticipantIndex !== -1) {
            // Update info if needed, or just warn
            console.log(`User ${userId} already in room ${roomId}, updating info.`);
            groupCalls[roomId][existingParticipantIndex] = { socketId: socket.id, userId, name };
        } else {
            if (groupCalls[roomId].length >= MAX_CALL_PARTICIPANTS) {
                console.log(`Room ${roomId} is full (max ${MAX_CALL_PARTICIPANTS} users)`);
                socket.emit("group-call-full", {
                    roomId,
                    maxParticipants: MAX_CALL_PARTICIPANTS,
                });
                return;
            }
            // Add new participant to room
            groupCalls[roomId].push({ socketId: socket.id, userId, name });
        }

        socket.join(roomId);

        // Get OTHER participants to connect to
        const otherParticipants = groupCalls[roomId].filter(p => p.socketId !== socket.id).map(p => ({
            socketId: p.socketId,
            userId: p.userId,
            name: p.name
        }));

        // Send existing participants to the new joiner
        socket.emit("existing-participants", { participants: otherParticipants });

        // Notify existing participants about new joiner
        socket.to(roomId).emit("user-joined-call", {
            socketId: socket.id,
            userId,
            name
        });
    });

    socket.on("invite-to-call", (data) => {
        const { roomId, userId, name, callType, inviteeId } = data;
        if (!roomId || !inviteeId || inviteeId === userId) return;

        if (!groupCalls[roomId]) {
            groupCalls[roomId] = [];
        }

        const isCallerInRoom = groupCalls[roomId].some(p => p.socketId === socket.id);
        if (!isCallerInRoom) {
            groupCalls[roomId].push({ socketId: socket.id, userId, name });
            socket.join(roomId);
        }

        if (groupCalls[roomId].length >= MAX_CALL_PARTICIPANTS) {
            socket.emit("group-call-full", {
                roomId,
                maxParticipants: MAX_CALL_PARTICIPANTS,
            });
            return;
        }

        const alreadyInCall = groupCalls[roomId].some(p => p.userId === inviteeId);
        if (alreadyInCall) return;

        const typeLabel = callType === "video" ? "video" : "voice";
        console.log(`User ${name} (${userId}) inviting ${inviteeId} to call room ${roomId}`);

        if (users[inviteeId]) {
            io.to(users[inviteeId]).emit("group-call-invitation", {
                roomId,
                callType: callType || "audio",
                callerName: name || "Someone",
                callerId: userId,
                participants: groupCalls[roomId],
            });
        }

        sendPushToUser(inviteeId, {
            title: `Incoming group ${typeLabel} call`,
            body: `${name || "Someone"} invited you to a ${typeLabel} call`,
            icon: "/vite.svg",
            badge: "/vite.svg",
            tag: `group-call-${roomId}`,
            type: "group-call",
            data: {
                url: `/?conversation=${roomId}`,
                roomId,
                chatId: roomId,
                callType: callType || "audio",
                callerId: userId,
                callerName: name || "Unknown",
            },
        }).catch((err) => {
            console.log("Error sending invite-to-call push:", err.message);
        });
    });

    socket.on("signal-to-peer", (data) => {
        const { targetSocketId, signal, callerId, callerName } = data;
        // console.log(`Relaying signal from ${socket.id} to ${targetSocketId}`);
        io.to(targetSocketId).emit("peer-signal", {
            signal,
            callerId,
            callerName,
            socketId: socket.id
        });
    });

    socket.on("leave-group-call", (data) => {
        const { roomId, userId } = data;
        console.log(`User ${userId} leaving group call room ${roomId}`);

        if (groupCalls[roomId]) {
            groupCalls[roomId] = groupCalls[roomId].filter(p => p.socketId !== socket.id);

            // Notify others in the room BEFORE deleting if empty (though no one left to notify if empty)
            socket.to(roomId).emit("user-left-call", { socketId: socket.id, userId });
            socket.leave(roomId);

            // If room is empty, delete it
            if (groupCalls[roomId].length === 0) {
                delete groupCalls[roomId];
                console.log(`Room ${roomId} is empty and deleted.`);
            }
        }
    });

    // used to listen client side events emitted by server side (server & client)
    socket.on("disconnect", () => {
        console.log("a user disconnected", socket.id);

        if (userId && users[userId]) {
            users[userId] = users[userId].filter(id => id !== socket.id);
            if (users[userId].length === 0) {
                delete users[userId];
                console.log("User fully offline:", userId);
            } else {
                console.log("User still has other tabs open:", userId, "Remaining sockets:", users[userId]);
            }
        }

        // Remove from any active group calls
        Object.keys(groupCalls).forEach(roomId => {
            const participant = groupCalls[roomId].find(p => p.socketId === socket.id);
            if (participant) {
                groupCalls[roomId] = groupCalls[roomId].filter(p => p.socketId !== socket.id);

                if (groupCalls[roomId].length === 0) {
                    delete groupCalls[roomId];
                } else {
                    io.to(roomId).emit("user-left-call", {
                        socketId: socket.id,
                        userId: participant.userId
                    });
                }
            }
        });

        io.emit("getOnlineUsers", Object.keys(users));
    })
})

export { app, io, server }