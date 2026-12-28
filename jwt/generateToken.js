import jwt from "jsonwebtoken";

const createTokenAndSaveCookie = (userId, res) => {
    const token = jwt.sign({ userId }, process.env.JWT_TOKEN, {
        expiresIn: "10d"
    });
    const isProduction = process.env.NODE_ENV === "production";
    res.cookie("jwt", token, {
        httpOnly: true,  // to protect xss attack
        secure: isProduction,  // Only use secure cookies over HTTPS in production
        sameSite: isProduction ? "none" : "lax",  // Allow cross-origin cookie in production HTTPS
        maxAge: 10 * 24 * 60 * 60 * 1000 // 10 days
    });
    return token;
};

export default createTokenAndSaveCookie; 