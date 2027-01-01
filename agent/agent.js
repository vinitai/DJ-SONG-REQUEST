require("dotenv").config({ path: require("path").join(__dirname, "../.env") });

const { io } = require("socket.io-client");

const SERVER_URL = process.env.DJ_SERVER_URL || "https://dj-song-request-rija.onrender.com";
const AGENT_TOKEN = process.env.AGENT_TOKEN;

if (!AGENT_TOKEN) {
  console.error("AGENT_TOKEN missing in project .env");
  process.exit(1);
}

const socket = io(`${SERVER_URL}/agent`, {
  auth: { token: AGENT_TOKEN },
  reconnection: true,
  reconnectionDelay: 3000,
  reconnectionDelayMax: 30000,
  timeout: 20000
});

socket.on("connect", () => {
  console.log("Connected securely to DJ Cloud.");
  console.log("Agent ID:", socket.id);
});

socket.on("connect_error", error => {
  console.error("Connection error:", error.message);
});

socket.on("disconnect", reason => {
  console.log("Disconnected:", reason);
});
