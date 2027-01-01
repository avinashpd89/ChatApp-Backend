import { Server } from "socket.io";
import http from "http";
import express from "express";
import { sendPushToUser } from "../utils/pushService.js";
import User from "../models/user.model.js";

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

// Emit getOnlineUsers to each connected user with blocked pairs filtered out
// so blocked users always appear offline on both mobile app and web until unblocked.
export const emitFilteredOnlineUsers = async () => {
    try {
        const onlineIds = Object.keys(users);
        if (onlineIds.length === 0) return;

        const userDocs = await User.find({ _id: { $in: onlineIds } })
            .select("_id blockedUsers")
            .lean();

        const blockedByMap = new Map();
        userDocs.forEach((doc) => {
            const uid = doc._id.toString();
            blockedByMap.set(
                uid,
                new Set((doc.blockedUsers || []).map((id) => id.toString()))
            );
        });

        for (const uid of onlineIds) {
            const sockets = users[uid];
            if (!sockets || sockets.length === 0) continue;
            const myBlocked = blockedByMap.get(uid) || new Set();
            const visibleOnline = onlineIds.filter((otherId) => {
                if (otherId === uid) return true;
                if (myBlocked.has(otherId)) return false;
                const otherBlocked = blockedByMap.get(otherId);
                if (otherBlocked && otherBlocked.has(uid)) return false;
                return true;
            });
            io.to(sockets).emit("getOnlineUsers", visibleOnline);
        }
    } catch (err) {
        console.log("Error emitting filtered online users:", err.message);
    }
};
// Track pending incoming 1-on-1 calls so a killed/offline receiver can fetch the SDP offer on launch
// and unanswered calls auto-cut after 60 seconds.
const pendingCalls = {}
const pendingMissedCalls = {}
const PENDING_CALL_TTL_MS = 60 * 1000
// Track active group calls: { roomId: [{ socketId, userId, name }] }
const groupCalls = {}
const MAX_CALL_PARTICIPANTS = 6

const clearPendingCall = (receiverId) => {
    const entry = pendingCalls[receiverId];
    if (entry?.timeoutId) {
        clearTimeout(entry.timeoutId);
    }
    delete pendingCalls[receiverId];
};

const recordMissedCall = (receiverId, callInfo) => {
    if (!receiverId || !callInfo?.from) return;
    const typeLabel = callInfo.callType === "video" ? "video" : "voice";
    const callerName = callInfo.name || "Unknown";
    const missedEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        contactId: callInfo.from,
        name: callerName,
        profilepic: callInfo.profilepic || null,
        type: callInfo.callType || "audio",
        direction: "missed",
        timestamp: new Date().toISOString(),
    };

    if (users[receiverId] && users[receiverId].length > 0) {
        io.to(users[receiverId]).emit("missedCall", missedEntry);
    } else {
        if (!pendingMissedCalls[receiverId]) {
            pendingMissedCalls[receiverId] = [];
        }
        pendingMissedCalls[receiverId].push(missedEntry);
        // Keep last 50 queued missed calls per offline user
        if (pendingMissedCalls[receiverId].length > 50) {
            pendingMissedCalls[receiverId] = pendingMissedCalls[receiverId].slice(-50);
        }
    }

    sendPushToUser(receiverId, {
        title: "Missed call",
        body: `${callerName} missed ${typeLabel} call`,
        icon: callInfo.profilepic || "/vite.svg",
        badge: "/vite.svg",
        tag: `missed-call-${callInfo.from}`,
        type: "missed_call",
        data: {
            type: "missed_call",
            callerId: callInfo.from,
            callerName,
            callType: callInfo.callType || "audio",
            timestamp: missedEntry.timestamp,
        },
    }).catch((err) => {
        console.log("Error sending missed call push notification:", err.message);
    });
};;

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
    // used to send filtered online status (blocked pairs always appear offline)
    emitFilteredOnlineUsers();

    // Deliver any missed calls that occurred while this user was offline
    if (userId && pendingMissedCalls[userId] && pendingMissedCalls[userId].length > 0) {
        const queued = pendingMissedCalls[userId];
        delete pendingMissedCalls[userId];
        queued.forEach((entry) => {
            socket.emit("missedCall", entry);
        });
    }

    // Automatically replay any active pending incoming call offer so a receiver opening
    // from a killed/closed state receives the SDP signal immediately upon connecting.
    if (userId && pendingCalls[userId]) {
        const pending = pendingCalls[userId];
        if (Date.now() - pending.timestamp <= PENDING_CALL_TTL_MS) {
            console.log("Auto-replaying pending call signal on connect to:", userId, "from:", pending.from);
            const { timeoutId, ...payload } = pending;
            socket.emit("callUser", payload);
        } else {
            clearPendingCall(userId);
        }
    }

    socket.on("callUser", (data) => {
        console.log("Server received callUser event:", data.from, "calling", data.userToCall);
        const { userToCall, signalData, from, name, callType, profilepic } = data;
        // Clear any stale pending incoming call directed at the caller now that they are calling out.
        if (from && pendingCalls[from]) {
            clearPendingCall(from);
        }
        // Cache the call offer so if the receiver's app was closed/killed and opens from FCM,
        // it can request the latest SDP offer right after connecting.
        if (userToCall) {
            clearPendingCall(userToCall);
            const timeoutId = setTimeout(() => {
                const pending = pendingCalls[userToCall];
                if (!pending || pending.from !== from) return;
                console.log("Call timed out after 60s:", from, "->", userToCall);
                clearPendingCall(userToCall);
                const callerTarget = users[from] ? users[from] : from;
                if (callerTarget) {
                    io.to(callerTarget).emit("callTimeout", { to: userToCall, reason: "no_answer" });
                }
                if (users[userToCall]) {
                    io.to(users[userToCall]).emit("callTimeout", { from, reason: "missed" });
                }
                recordMissedCall(userToCall, pending);
            }, PENDING_CALL_TTL_MS);

            pendingCalls[userToCall] = {
                from,
                callerId: from,
                name,
                signal: signalData,
                callType: callType || "audio",
                profilepic,
                timestamp: Date.now(),
                timeoutId,
            };
        }
        if (users[userToCall]) {
            console.log("Target user found, emitting callUser to:", users[userToCall], "Type:", callType);
            io.to(users[userToCall]).emit("callUser", { signal: signalData, from, callerId: from, name, callType, profilepic });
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

    socket.on("requestCallSignal", (data) => {
        const targetUserId = userId || data?.userId;
        if (!targetUserId) return;
        const pending = pendingCalls[targetUserId];
        if (!pending) return;
        if (Date.now() - pending.timestamp > PENDING_CALL_TTL_MS) {
            clearPendingCall(targetUserId);
            return;
        }
        if (data?.callerId && pending.from !== data.callerId) {
            return;
        }
        console.log("Replaying pending call signal to:", targetUserId, "from:", pending.from);
        const { timeoutId, ...payload } = pending;
        socket.emit("callUser", payload);
    });

    socket.on("answerCall", (data) => {
        console.log("Server received answerCall event to:", data.to);
        if (userId) {
            clearPendingCall(userId);
        }
        const target = users[data.to] ? users[data.to] : data.to;
        io.to(target).emit("callAccepted", data.signal);
    });

    socket.on("rejectCall", (data) => {
        console.log("Server received rejectCall event to:", data?.to, "roomId:", data?.roomId, "isGroup:", data?.isGroup);
        if (userId) {
            clearPendingCall(userId);
        }
        const target = users[data?.to] ? users[data.to] : data?.to;
        if (data?.isGroup || data?.roomId) {
            // Never cut an ongoing 1-on-1/group call when an invited user declines
            if (target) {
                io.to(target).emit("group-call-declined", {
                    roomId: data.roomId,
                    userId,
                    name: data.name || "User",
                });
            }
            return;
        }
        if (target) {
            io.to(target).emit("callRejected");
        }
    });

    socket.on("endCall", (data) => {
        console.log("Server received endCall event to:", data.to);
        if (userId && pendingCalls[userId]) {
            clearPendingCall(userId);
        }
        if (data?.to && pendingCalls[data.to]) {
            const pending = pendingCalls[data.to];
            clearPendingCall(data.to);
            // If caller cancelled/ended before receiver answered, treat as missed call
            if (pending.from === userId) {
                recordMissedCall(data.to, pending);
            }
        }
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
        const { roomId, userId, name } = data || {};
        if (!roomId) return;
        console.log(`User ${name} (${userId}) joining group call room ${roomId}`);

        if (!groupCalls[roomId]) {
            groupCalls[roomId] = [];
        }

        // Check if user is already in the room (by socketId or userId) to avoid duplicates
        const existingParticipantIndex = groupCalls[roomId].findIndex(
            (p) => p.socketId === socket.id || (userId && p.userId === userId)
        );
        if (existingParticipantIndex !== -1) {
            console.log(`User ${userId} already in room ${roomId}, updating socket/info.`);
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
        socket.emit("existing-participants", { roomId, participants: otherParticipants });

        // Notify existing participants about new joiner
        socket.to(roomId).emit("user-joined-call", {
            roomId,
            socketId: socket.id,
            userId,
            name
        });
    });

    socket.on("invite-to-call", (data) => {
        const { roomId, userId, name, callType, inviteeId, existingPeerId } = data || {};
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

        // If this was a 1-on-1 call being upgraded to a group call, notify the other
        // present user so they join the room and connect to newly added participant(s).
        if (
            existingPeerId &&
            existingPeerId !== userId &&
            existingPeerId !== inviteeId &&
            !groupCalls[roomId].some(p => p.userId === existingPeerId)
        ) {
            if (users[existingPeerId]) {
                console.log(`Upgrading 1-on-1 call for ${existingPeerId} into room ${roomId}`);
                io.to(users[existingPeerId]).emit("call-upgraded-to-group", {
                    roomId,
                    callType: callType || "audio",
                    fromUserId: userId,
                    fromSocketId: socket.id,
                    fromName: name || "Someone",
                });
            }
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

    socket.on("screen-share-status", (data) => {
        const { to, roomId, isSharing } = data || {};
        if (roomId) {
            socket.to(roomId).emit("screen-share-status", {
                userId,
                socketId: socket.id,
                isSharing: !!isSharing,
            });
        } else if (to && users[to]) {
            io.to(users[to]).emit("screen-share-status", {
                userId,
                socketId: socket.id,
                isSharing: !!isSharing,
            });
        }
    });

    socket.on("renegotiate-offer", (data) => {
        const { to, targetSocketId, offer } = data || {};
        if ((!to && !targetSocketId) || !offer) return;
        const target = targetSocketId || (users[to] ? users[to] : to);
        io.to(target).emit("renegotiate-offer", {
            from: userId,
            fromSocketId: socket.id,
            offer,
        });
    });

    socket.on("renegotiate-answer", (data) => {
        const { to, targetSocketId, answer } = data || {};
        if ((!to && !targetSocketId) || !answer) return;
        const target = targetSocketId || (users[to] ? users[to] : to);
        io.to(target).emit("renegotiate-answer", {
            from: userId,
            fromSocketId: socket.id,
            answer,
        });
    });

    socket.on("video-switch-request", (data) => {
        const { to, fromName } = data || {};
        if (!to || !users[to]) return;
        io.to(users[to]).emit("video-switch-request", {
            from: userId,
            fromName: fromName || "User",
        });
    });

    socket.on("video-switch-response", (data) => {
        const { to, accepted } = data || {};
        if (!to || !users[to]) return;
        io.to(users[to]).emit("video-switch-response", {
            from: userId,
            accepted: !!accepted,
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

        emitFilteredOnlineUsers();
    })
})

export { app, io, server }