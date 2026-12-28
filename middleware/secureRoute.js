import jwt from "jsonwebtoken";
import User from "../models/user.model.js";


const secureRoute = async (req, res, next) => {
    try {
        // Support both cookie and Authorization header (for mobile apps)
        let token = req.cookies.jwt;
        
        // Check Authorization header for Bearer token
        if (!token && req.headers.authorization) {
            const authHeader = req.headers.authorization;
            if (authHeader.startsWith('Bearer ')) {
                token = authHeader.substring(7); // Remove 'Bearer ' prefix
            }
        }
        
        if(!token) {
            return res.status(401).json({error: "No token, authorization denied"})
        }
        const decoded = jwt.verify(token, process.env.JWT_TOKEN);
        if (!decoded) {
            return res.status(401).json({error: "Invalid Token"});
        }
        const user = await User.findById(decoded.userId).select("-password");
        if(!user){
            return res.status(401).json({error: "No user found"});
        }
        req.user = user;
        next();
    } catch (error) {
        if (error.name === "TokenExpiredError" || error.name === "JsonWebTokenError") {
            return res.status(401).json({ error: "Invalid or expired token" });
        }
        console.log("Error in secureRoute: ", error)
        res.status(500).json({error: "Internal server error"});
    }
}

export default secureRoute;