import jwt from "jsonwebtoken";

const createTokenAndSaveCookie = (userId, res) => {
    const token = jwt.sign({ userId }, process.env.JWT_TOKEN, {
        expiresIn: "10d"
    });
    res.cookie("jwt", token, {
        httpOnly: true,  // to protect xss attack
        secure: process.env.NODE_ENV === "production",  // Only use secure cookies over HTTPS in production
        sameSite: "lax",  // Allow cookie across localhost proxy requests
        maxAge: 10 * 24 * 60 * 60 * 1000 // 10 days
    });
    return token;
};

export default createTokenAndSaveCookie; 