require("dotenv").config();
const express = require("express");
const http = require("http");
const os = require("os");
const { Server } = require("socket.io");
const yts = require("yt-search");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const QRCode = require("qrcode");

// Use PostgreSQL when DATABASE_URL is configured (Render/Neon).
const USE_DATABASE = Boolean(process.env.DATABASE_URL);
const requestRepository = USE_DATABASE
  ? require("./database/request-repository")
  : null;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const REQUESTS_FILE = path.join(DATA_DIR, "requests.json");
const FOLDERS_FILE = process.env.FOLDERS_FILE
  ? path.resolve(process.env.FOLDERS_FILE)
  : path.join(__dirname, "music-folders.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const COOKIE_NAME = "dj_auth";
const AUTH_DURATION = 12 * 60 * 60 * 1000;
const MUSIC_CACHE_DURATION = 60 * 1000;
const MAX_REQUESTS = 1000;
const MAX_LIBRARY_FILES = 100000;
const MAX_SCAN_DEPTH = 15;
const AUDIO_EXTENSIONS = new Set([
  ".mp3", ".m4a", ".wav", ".aac", ".flac", ".ogg", ".aiff", ".alac", ".wma"
]);
const STATUSES = new Set(["pending", "approved", "rejected", "playing", "played"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

if (process.env.TRUST_PROXY === "1") {
  app.set("trust proxy", 1);
}

app.use(express.json({ limit: "20kb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

const ENV_FILE = path.join(__dirname, ".env");

if (fs.existsSync(ENV_FILE)) {
  const lines = fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/);

  for (const line of lines) {
    const match = line.match(/^\s*DJ_PASSWORD\s*=\s*(.*?)\s*$/);

    if (match && !process.env.DJ_PASSWORD) {
      process.env.DJ_PASSWORD = match[1].replace(/^["']|["']$/g, "");
    }
  }
}

const DJ_PASSWORD = process.env.DJ_PASSWORD;

if (!DJ_PASSWORD) {
  console.error("ERROR: DJ_PASSWORD missing. Create a .env file first.");
  process.exit(1);
}

if (DJ_PASSWORD.length < 8) {
  console.warn("WARNING: DJ password is shorter than 8 characters. Use a longer password on a shared network.");
}

function signToken(expiry) {
  return crypto
    .createHmac("sha256", DJ_PASSWORD)
    .update(String(expiry))
    .digest("hex");
}

function createToken() {
  const expiry = Date.now() + AUTH_DURATION;
  return `${expiry}.${signToken(expiry)}`;
}

function getCookie(cookieHeader, name) {
  if (!cookieHeader) return null;

  const cookies = cookieHeader.split(";");

  for (const cookie of cookies) {
    const parts = cookie.trim().split("=");

    if (parts.shift() === name) {
      try {
        return decodeURIComponent(parts.join("="));
      } catch (error) {
        return null;
      }
    }
  }

  return null;
}

function verifyToken(token) {
  if (!token || typeof token !== "string" || token.length > 200) return false;

  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const [expiryText, signature] = parts;
  const expiry = Number(expiryText);

  if (!Number.isSafeInteger(expiry) || expiry < Date.now()) {
    return false;
  }

  const expected = signToken(expiry);

  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;

  return crypto.timingSafeEqual(
    Buffer.from(signature, "hex"),
    Buffer.from(expected, "hex")
  );
}

function passwordsMatch(supplied, expected) {
  const a = crypto.createHash("sha256").update(String(supplied), "utf8").digest();
  const b = crypto.createHash("sha256").update(String(expected), "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function isAuthenticated(req) {
  const token = getCookie(req.headers.cookie, COOKIE_NAME);
  return verifyToken(token);
}

function wantsJson(req) {
  return req.path.startsWith("/api/") ||
    (req.headers.accept || "").includes("application/json");
}

function requireDjAuth(req, res, next) {
  if (!isAuthenticated(req)) {
    if (wantsJson(req)) {
      return res.status(401).json({ error: "DJ login required." });
    }

    return res.redirect("/dj-login.html");
  }

  next();
}

function setAuthCookie(res, token, req) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";

  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${AUTH_DURATION / 1000}${secure ? "; Secure" : ""}`
  );
}

function clearAuthCookie(res, req) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";

  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? "; Secure" : ""}`
  );
}

let requests = [];
let MUSIC_FOLDERS = [];
let musicFilesCache = [];
let lastMusicScan = 0;
let libraryScanned = false;
let scanPromise = null;
let pickerBusy = false;
let persistQueue = Promise.resolve();

let agentSocket = null;
let agentLibrary = {
  folders: [],
  details: [],
  songCount: 0,
  scannedAt: null
};

function agentRequest(event, payload = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    if (!agentSocket || !agentSocket.connected) {
      return reject(new Error("Local DJ Agent is offline. Start the Agent on your DJ laptop."));
    }

    agentSocket.timeout(timeout).emit(event, payload, (error, result) => {
      if (error) return reject(new Error("Local DJ Agent did not respond in time."));
      if (!result || result.success === false) {
        return reject(new Error(result?.error || "Local DJ Agent operation failed."));
      }
      resolve(result);
    });
  });
}

function updateAgentLibrary(data) {
  if (!data || !Array.isArray(data.folders)) return;

  agentLibrary = {
    folders: data.folders.filter(item => typeof item === "string"),
    details: Array.isArray(data.details) ? data.details : [],
    songCount: Math.max(0, Number(data.songCount) || 0),
    scannedAt: data.scannedAt || null
  };
}

function cleanText(value) {
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function youtubeId(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");

    let videoId = null;

    if (host === "youtu.be") {
      videoId = parsed.pathname.split("/").filter(Boolean)[0] || null;
    } else if (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com"
    ) {
      videoId = parsed.searchParams.get("v");

      if (!videoId) {
        const parts = parsed.pathname.split("/").filter(Boolean);
        if (["shorts", "live", "embed", "v"].includes(parts[0])) {
          videoId = parts[1] || null;
        }
      }
    }

    if (videoId && /^[\w-]{6,20}$/.test(videoId)) return videoId;
  } catch (error) {
    return null;
  }

  return null;
}

function isYouTubeUrl(url) {
  if (typeof url !== "string" || url.length > 500) return false;
  return Boolean(youtubeId(url));
}

function safeThumbnail(url) {
  if (typeof url !== "string" || url.length > 500) return "";

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch (error) {
    return "";
  }
}

function normalizeMatchText(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function writeJsonAtomic(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.promises.rename(tmp, file);
}

function persistRequests() {
  if (USE_DATABASE) return Promise.resolve();

  const snapshot = requests.map(item => ({ ...item, localMatches: item.localMatches || [] }));

  persistQueue = persistQueue
    .then(() => writeJsonAtomic(REQUESTS_FILE, { version: 1, requests: snapshot }))
    .catch(error => {
      console.log("Could not save requests:", error.message);
    });

  return persistQueue;
}

function persistFolders() {
  return writeJsonAtomic(FOLDERS_FILE, MUSIC_FOLDERS);
}

function sanitizeStoredRequest(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.id !== "string" || !UUID_RE.test(item.id)) return null;
  if (typeof item.guestName !== "string" || typeof item.title !== "string") return null;
  if (!isYouTubeUrl(item.url)) return null;

  const status = STATUSES.has(item.status) ? item.status : "pending";
  const createdAt = typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString();
  const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : createdAt;
  const matches = Array.isArray(item.localMatches) ? item.localMatches.slice(0, 5) : [];

  return {
    id: item.id,
    guestName: cleanText(item.guestName).slice(0, 60),
    title: cleanText(item.title).slice(0, 200),
    url: item.url.trim(),
    message: cleanText(item.message || "").slice(0, 200),
    status,
    createdAt,
    updatedAt,
    localMatches: matches
      .filter(match => match && typeof match.name === "string" && typeof match.path === "string")
      .map(match => ({
        name: cleanText(match.name).slice(0, 300),
        path: String(match.path).slice(0, 1024),
        score: Math.max(0, Math.min(100, Number(match.score) || 0))
      }))
  };
}

async function loadState() {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });

  if (fs.existsSync(FOLDERS_FILE)) {
    try {
      const savedFolders = JSON.parse(await fs.promises.readFile(FOLDERS_FILE, "utf8"));

      if (Array.isArray(savedFolders)) {
        const normalized = [...new Set(
          savedFolders.filter(folder => typeof folder === "string" && folder.trim())
            .map(folder => path.resolve(folder.trim()))
        )];
        MUSIC_FOLDERS = normalized;

        const unchanged = savedFolders.length === normalized.length &&
          savedFolders.every((folder, index) => folder === normalized[index]);

        if (!unchanged) {
          await persistFolders();
        }
      }
    } catch (error) {
      console.log("Could not load saved music folders.");
    }
  }

  if (USE_DATABASE) {
    requests = await requestRepository.getAll();
    console.log(`Loaded ${requests.length} requests from PostgreSQL`);
    return;
  }

  if (!fs.existsSync(REQUESTS_FILE)) return;

  try {
    const saved = JSON.parse(await fs.promises.readFile(REQUESTS_FILE, "utf8"));
    const stored = Array.isArray(saved) ? saved : saved.requests;

    if (!Array.isArray(stored)) {
      throw new Error("Request history has an unexpected format.");
    }

    requests = stored.map(sanitizeStoredRequest).filter(Boolean);
    let playingSeen = false;

    for (const request of requests) {
      if (request.status !== "playing") continue;
      if (playingSeen) request.status = "approved";
      playingSeen = true;
    }
  } catch (error) {
    const damaged = `${REQUESTS_FILE}.corrupt-${Date.now()}`;

    try {
      await fs.promises.rename(REQUESTS_FILE, damaged);
    } catch (renameError) {
      console.log("Could not move damaged request history.");
    }

    requests = [];
    console.log("Request history could not be read. Started with an empty queue.");
  }
}

async function scanMusicFolder(folder) {
  const files = [];
  const seen = new Set();

  async function scan(currentFolder, depth) {
    if (files.length >= MAX_LIBRARY_FILES || depth > MAX_SCAN_DEPTH) return;

    let realFolder;

    try {
      realFolder = await fs.promises.realpath(currentFolder);
    } catch (error) {
      return;
    }

    if (seen.has(realFolder)) return;
    seen.add(realFolder);

    let items;

    try {
      items = await fs.promises.readdir(currentFolder, { withFileTypes: true });
    } catch (error) {
      console.log("Folder access error:", currentFolder);
      return;
    }

    for (const item of items) {
      if (files.length >= MAX_LIBRARY_FILES) return;
      if (item.name.startsWith(".")) continue;

      const fullPath = path.join(currentFolder, item.name);

      try {
        if (item.isDirectory()) {
          await scan(fullPath, depth + 1);
          continue;
        }

        if (item.isSymbolicLink()) {
          const stat = await fs.promises.stat(fullPath);

          if (stat.isDirectory()) {
            await scan(fullPath, depth + 1);
          } else if (stat.isFile() && AUDIO_EXTENSIONS.has(path.extname(item.name).toLowerCase())) {
            files.push(fileRecord(fullPath, item.name));
          }

          continue;
        }

        if (item.isFile() && AUDIO_EXTENSIONS.has(path.extname(item.name).toLowerCase())) {
          files.push(fileRecord(fullPath, item.name));
        }
      } catch (error) {
        continue;
      }

      if (files.length % 400 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }

  if (fs.existsSync(folder)) {
    await scan(folder, 0);
  }

  return files;
}

function fileRecord(fullPath, fileName) {
  const name = path.parse(fileName).name;

  return {
    name,
    path: fullPath,
    norm: normalizeMatchText(name),
    lower: name.toLowerCase()
  };
}

async function getMusicFiles(force = false) {
  const now = Date.now();

  if (!force && libraryScanned && now - lastMusicScan < MUSIC_CACHE_DURATION) {
    return musicFilesCache;
  }

  if (scanPromise) return scanPromise;

  scanPromise = (async () => {
    const files = [];

    for (const folder of MUSIC_FOLDERS) {
      const found = await scanMusicFolder(folder);
      files.push(...found);
      if (files.length >= MAX_LIBRARY_FILES) break;
    }

    musicFilesCache = files.slice(0, MAX_LIBRARY_FILES);
    lastMusicScan = Date.now();
    libraryScanned = true;
    console.log(`Music library scanned: ${musicFilesCache.length} songs`);
    return musicFilesCache;
  })().finally(() => {
    scanPromise = null;
  });

  return scanPromise;
}

function findSimilarSongs(songTitle, musicFiles = musicFilesCache) {
  const searchName = normalizeMatchText(songTitle);
  const words = songTitle.toLowerCase().split(/\s+/);
  const usefulWords = words.filter(word => word.length > 2);

  return musicFiles
    .map(file => {
      const fileName = file.norm || normalizeMatchText(file.name);
      const lowerName = file.lower || file.name.toLowerCase();
      let score = 0;

      if (searchName && fileName === searchName) {
        score = 100;
      } else if (
        searchName &&
        (fileName.includes(searchName) || searchName.includes(fileName))
      ) {
        score = 80;
      } else if (usefulWords.length) {
        const matched = usefulWords.filter(word => lowerName.includes(word));
        score = Math.round(matched.length / usefulWords.length * 100);
      }

      return {
        name: file.name,
        path: file.path,
        score
      };
    })
    .filter(file => file.score >= 40)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

function createRateLimiter(maxRequests, windowMs) {
  const attempts = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();

    for (const [ip, data] of attempts) {
      if (now - data.start >= windowMs) {
        attempts.delete(ip);
      }
    }
  }, windowMs);

  cleanup.unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let data = attempts.get(ip);

    if (!data || now - data.start >= windowMs) {
      data = { start: now, count: 0 };
      attempts.set(ip, data);
    }

    data.count += 1;

    if (data.count > maxRequests) {
      const retry = Math.max(1, Math.ceil((windowMs - (now - data.start)) / 1000));
      res.setHeader("Retry-After", retry);
      return res.status(429).json({
        error: "Too many attempts. Please try again later."
      });
    }

    next();
  };
}

const loginLimiter = createRateLimiter(5, 15 * 60 * 1000);
const requestLimiter = createRateLimiter(8, 10 * 60 * 1000);
const searchLimiter = createRateLimiter(60, 10 * 60 * 1000);
const statusLimiter = createRateLimiter(120, 10 * 60 * 1000);
const folderLimiter = createRateLimiter(30, 10 * 60 * 1000);
const openLimiter = createRateLimiter(60, 10 * 60 * 1000);

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(value => {
      clearTimeout(timer);
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function emitRequestUpdated(request) {
  io.to("dj").emit("request-updated", request);
}

function queuePosition(request) {
  if (!request || request.status !== "pending") return null;

  const pending = requests
    .filter(item => item.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const index = pending.findIndex(item => item.id === request.id);
  return index === -1 ? null : index + 1;
}

function publicBoard() {
  const nowPlaying = requests.find(item => item.status === "playing");
  const upNext = requests
    .filter(item => item.status === "approved" || item.status === "pending")
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "approved" ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    })
    .slice(0, 12)
    .map(item => ({
      title: item.title,
      guestName: item.guestName,
      status: item.status === "approved" ? "approved" : "pending"
    }));

  const recentlyPlayed = requests
    .filter(item => item.status === "played")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 3)
    .map(item => ({
      title: item.title,
      guestName: item.guestName
    }));

  return {
    nowPlaying: nowPlaying
      ? { title: nowPlaying.title, guestName: nowPlaying.guestName }
      : null,
    upNext,
    recentlyPlayed,
    pendingCount: requests.filter(item => item.status === "pending").length
  };
}

function trimRequests() {
  if (requests.length <= MAX_REQUESTS) return;

  const ranked = [...requests].sort((a, b) => {
    const aDone = a.status === "played" || a.status === "rejected" ? 0 : 1;
    const bDone = b.status === "played" || b.status === "rejected" ? 0 : 1;
    if (aDone !== bDone) return aDone - bDone;
    return a.createdAt.localeCompare(b.createdAt);
  });

  const removeIds = new Set(ranked.slice(0, requests.length - MAX_REQUESTS).map(item => item.id));
  requests = requests.filter(item => !removeIds.has(item.id));
}

function applyStatus(request, status) {
  const now = new Date().toISOString();
  const changed = [];

  if (status === "playing") {
    for (const item of requests) {
      if (item.id !== request.id && item.status === "playing") {
        item.status = "approved";
        item.updatedAt = now;
        changed.push(item);
      }
    }
  }

  request.status = status;
  request.updatedAt = now;
  changed.push(request);
  return changed;
}

function folderDetails() {
  return MUSIC_FOLDERS.map(folder => ({
    path: folder,
    exists: fs.existsSync(folder)
  }));
}

function isDangerousRoot(folder) {
  return path.resolve(folder) === path.parse(folder).root;
}

async function normalizeExistingFolder(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 1024) {
    return { error: "Enter a valid folder path." };
  }

  const folder = path.resolve(input.trim());

  if (isDangerousRoot(folder)) {
    return { error: "Choose a music folder, not the whole disk." };
  }

  let stat;

  try {
    stat = await fs.promises.stat(folder);
  } catch (error) {
    return { error: "Selected folder not found." };
  }

  if (!stat.isDirectory()) {
    return { error: "Selected folder not found." };
  }

  return { folder };
}

function isInsideMusicFolders(filePath) {
  let resolved;

  try {
    resolved = fs.realpathSync(filePath);
  } catch (error) {
    return false;
  }

  if (!AUDIO_EXTENSIONS.has(path.extname(resolved).toLowerCase())) return false;

  return MUSIC_FOLDERS.some(folder => {
    let root;

    try {
      root = fs.realpathSync(folder);
    } catch (error) {
      return false;
    }

    const relative = path.relative(root, resolved);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
}

function openLocalFile(filePath, action) {
  return new Promise((resolve, reject) => {
    let command = "open";
    let args = action === "reveal" ? ["-R", filePath] : [filePath];

    if (process.platform === "win32") {
      command = "explorer.exe";
      args = action === "reveal" ? [`/select,${filePath}`] : [filePath];
    } else if (process.platform !== "darwin") {
      command = "xdg-open";
      args = [filePath];
    }

    execFile(command, args, { timeout: 15000 }, error => {
      if (error && !(process.platform === "win32" && command === "explorer.exe")) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function lanUrls() {
  const urls = new Set();
  let interfaces = {};

  try {
    interfaces = os.networkInterfaces() || {};
  } catch (error) {
    console.log("Could not list network addresses. Guest QR will use localhost.");
  }

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const family = entry.family === 4 || entry.family === "IPv4";
      if (entry.internal || !family) continue;
      if (entry.address.startsWith("169.254.")) continue;
      urls.add(`http://${entry.address}:${PORT}/`);
    }
  }

  if (!urls.size) {
    urls.add(`http://localhost:${PORT}/`);
  }

  return [...urls];
}

app.post("/api/dj-login", loginLimiter, (req, res) => {
  const password = req.body?.password;

  if (typeof password !== "string" || !password || password.length > 200) {
    return res.status(400).json({ error: "Invalid password." });
  }

  if (!passwordsMatch(password, DJ_PASSWORD)) {
    return res.status(401).json({ error: "Incorrect password." });
  }

  setAuthCookie(res, createToken(), req);
  res.json({ success: true });
});

app.post("/api/dj-logout", requireDjAuth, (req, res) => {
  clearAuthCookie(res, req);
  res.json({ success: true });
});

app.get("/dj.html", requireDjAuth, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "dj.html"));
});

app.get("/dj", requireDjAuth, (req, res) => {
  res.redirect("/dj.html");
});

app.use(express.static(PUBLIC_DIR));

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.get("/api/search", searchLimiter, async (req, res) => {
  try {
    const query = req.query.q;

    if (!query || typeof query !== "string" || !query.trim() || query.length > 200) {
      return res.status(400).json({ error: "Enter a valid song name." });
    }

    const result = await withTimeout(
      yts(cleanText(query)),
      12000,
      "YouTube search timed out."
    );

    const videos = Array.isArray(result?.videos) ? result.videos : [];
    const songs = videos.slice(0, 10).map(song => ({
      title: cleanText(song.title || "Untitled").slice(0, 200),
      url: isYouTubeUrl(song.url) ? song.url : "",
      thumbnail: safeThumbnail(song.thumbnail),
      duration: cleanText(song.timestamp || "").slice(0, 20)
    })).filter(song => song.url);

    res.json(songs);
  } catch (error) {
    res.status(500).json({ error: "YouTube search failed." });
  }
});

app.get("/api/board", statusLimiter, (req, res) => {
  res.json(publicBoard());
});

app.get("/api/requests/:id/public", statusLimiter, (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: "Request not found." });
  }

  const request = requests.find(item => item.id === req.params.id);

  if (!request) {
    return res.status(404).json({ error: "Request not found." });
  }

  res.json({
    id: request.id,
    title: request.title,
    guestName: request.guestName,
    status: request.status,
    position: queuePosition(request)
  });
});

app.post("/api/request", requestLimiter, async (req, res) => {
  const body = req.body || {};
  const guestName = typeof body.guestName === "string" ? cleanText(body.guestName) : "";
  const title = typeof body.title === "string" ? cleanText(body.title) : "";
  const url = typeof body.url === "string" ? body.url.trim() : "";
  const message = typeof body.message === "string" ? cleanText(body.message) : "";

  if (!guestName || !title || !url) {
    return res.status(400).json({ error: "Name, song title, and YouTube link are required." });
  }

  if (body.message != null && typeof body.message !== "string") {
    return res.status(400).json({ error: "Invalid dedication." });
  }

  if (guestName.length > 60 || title.length > 200 || message.length > 200) {
    return res.status(400).json({ error: "Name, song title, or dedication is too long." });
  }

  if (!isYouTubeUrl(url)) {
    return res.status(400).json({ error: "Use a YouTube song link." });
  }

  const videoId = youtubeId(url);
  const duplicate = requests.find(item =>
    ["pending", "approved", "playing"].includes(item.status) &&
    youtubeId(item.url) === videoId
  );

  if (duplicate) {
    return res.status(409).json({
      error: "This song is already in the DJ queue."
    });
  }

  let localMatches = [];

  try {
    const result = await agentRequest("agent:match", { title }, 3500);
    localMatches = Array.isArray(result.matches) ? result.matches.slice(0, 5) : [];
  } catch (error) {
    console.log("Local Agent matching unavailable:", error.message);
  }

  const now = new Date().toISOString();
  const request = {
    id: crypto.randomUUID(),
    guestName,
    title,
    url,
    message,
    status: "pending",
    createdAt: now,
    updatedAt: now,
    localMatches
  };

  // Save to PostgreSQL before confirming the guest request.
  if (USE_DATABASE) {
    await requestRepository.create(request);
  }

  requests.push(request);
  trimRequests();
  await persistRequests();

  io.to("dj").emit("new-request", request);

  res.json({
    success: true,
    message: "Song request submitted!",
    request: {
      id: request.id,
      title: request.title,
      status: request.status,
      position: queuePosition(request)
    }
  });
});

app.get("/api/requests", requireDjAuth, async (req, res) => {
  if (agentSocket?.connected) {
    await Promise.all(requests
      .filter(item => ["pending", "approved", "playing"].includes(item.status))
      .map(async item => {
        try {
          const result = await agentRequest("agent:match", { title: item.title }, 5000);
          item.localMatches = Array.isArray(result.matches) ? result.matches.slice(0, 5) : [];
        } catch (error) {
          // Keep the last known matches if the Agent is temporarily busy.
        }
      }));
  }

  res.json(requests);
});

app.post("/api/requests/:id/status", requireDjAuth, async (req, res) => {
  const { status } = req.body || {};

  if (!STATUSES.has(status) || status == null) {
    return res.status(400).json({ error: "Invalid status." });
  }

  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: "Request not found." });
  }

  const request = requests.find(item => item.id === req.params.id);

  if (!request) {
    return res.status(404).json({ error: "Request not found." });
  }

  if (USE_DATABASE) {
    const updated = await requestRepository.updateStatus(request.id, status);
    if (!updated) {
      return res.status(404).json({ error: "Request not found." });
    }

    // Reload the full queue so a previous "playing" item also updates.
    const previousMatches = new Map(requests.map(item => [item.id, item.localMatches || []]));
    requests = await requestRepository.getAll();
    requests = requests.map(item => ({
      ...item,
      localMatches: previousMatches.get(item.id) || []
    }));
    io.to("dj").emit("requests-snapshot", requests);
    const current = requests.find(item => item.id === request.id);
    return res.json({ success: true, request: current });
  }

  const changed = applyStatus(request, status);
  await persistRequests();
  changed.forEach(emitRequestUpdated);

  res.json({ success: true, request });
});

app.delete("/api/requests/:id", requireDjAuth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: "Request not found." });
  }

  if (USE_DATABASE) {
    const removed = await requestRepository.remove(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: "Request not found." });
    }
    requests = requests.filter(item => item.id !== req.params.id);
  } else {
    const before = requests.length;
    requests = requests.filter(item => item.id !== req.params.id);

    if (requests.length === before) {
      return res.status(404).json({ error: "Request not found." });
    }
  }

  await persistRequests();
  io.to("dj").emit("requests-snapshot", requests);
  res.json({ success: true });
});

app.post("/api/requests/:id/rematch", requireDjAuth, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) {
    return res.status(400).json({ error: "Request not found." });
  }

  const request = requests.find(item => item.id === req.params.id);

  if (!request) {
    return res.status(404).json({ error: "Request not found." });
  }

  try {
    const result = await agentRequest("agent:match", { title: request.title });
    request.localMatches = Array.isArray(result.matches) ? result.matches.slice(0, 5) : [];
  } catch (error) {
    return res.status(503).json({ error: error.message });
  }

  request.updatedAt = new Date().toISOString();
  await persistRequests();
  emitRequestUpdated(request);
  res.json({ success: true, request });
});

app.post("/api/requests/clear", requireDjAuth, async (req, res) => {
  const scope = req.body?.scope === "all" ? "all" : "finished";

  if (USE_DATABASE) {
    await requestRepository.clear(scope);
    requests = await requestRepository.getAll();
  } else if (scope === "all") {
    requests = [];
  } else {
    requests = requests.filter(item =>
      item.status !== "played" && item.status !== "rejected"
    );
  }

  await persistRequests();
  io.to("dj").emit("requests-snapshot", requests);
  res.json({ success: true, requests });
});

app.get("/api/music-folders", requireDjAuth, (req, res) => {
  res.json({
    online: Boolean(agentSocket?.connected),
    folders: agentLibrary.folders,
    details: agentLibrary.details,
    songCount: agentLibrary.songCount,
    scannedAt: agentLibrary.scannedAt
  });
});

app.post("/api/music-folders", requireDjAuth, folderLimiter, async (req, res) => {
  const folder = req.body?.folder;
  if (typeof folder !== "string" || !folder.trim() || folder.length > 1024) {
    return res.status(400).json({ error: "Enter a valid folder path." });
  }

  const cleanFolder = folder.trim();
  const resolvedFolder = path.resolve(cleanFolder);
  const windowsResolvedFolder = path.win32.resolve(cleanFolder);

  const isFilesystemRoot =
    resolvedFolder === path.parse(resolvedFolder).root ||
    windowsResolvedFolder.toLowerCase() ===
      path.win32.parse(windowsResolvedFolder).root.toLowerCase();

  if (isFilesystemRoot) {
    return res.status(400).json({ error: "The whole disk cannot be added as a music folder." });
  }

  try {
    const result = await agentRequest("agent:add-folder", { folder: cleanFolder });
    updateAgentLibrary(result);
    res.json(result);
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.post("/api/music-folders/remove", requireDjAuth, folderLimiter, async (req, res) => {
  const folder = req.body?.folder;
  if (typeof folder !== "string" || !folder.trim()) {
    return res.status(400).json({ error: "Select a valid folder." });
  }

  try {
    const result = await agentRequest("agent:remove-folder", { folder });
    updateAgentLibrary(result);
    res.json(result);
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.post("/api/music-folders/add", requireDjAuth, folderLimiter, async (req, res) => {
  try {
    const result = await agentRequest("agent:pick-folder", {}, 120000);
    updateAgentLibrary(result);
    res.json(result);
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.post("/api/music/rescan", requireDjAuth, folderLimiter, async (req, res) => {
  try {
    const result = await agentRequest("agent:rescan", {}, 120000);
    updateAgentLibrary(result);
    res.json({
      success: true,
      songCount: result.songCount,
      scannedAt: result.scannedAt
    });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.get("/api/local-search", requireDjAuth, async (req, res) => {
  const query = req.query.q;

  if (!query || typeof query !== "string" || !query.trim() || query.length > 200) {
    return res.status(400).json({ error: "Enter a song name." });
  }

  try {
    const result = await agentRequest("agent:search", { query: cleanText(query) });
    res.json({ matches: result.matches || [] });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.post("/api/music/open", requireDjAuth, openLimiter, async (req, res) => {
  const action = req.body?.action;
  const filePath = req.body?.filePath;

  if (action !== "play" && action !== "reveal") {
    return res.status(400).json({ error: "Invalid action." });
  }

  if (typeof filePath !== "string" || !filePath.trim() || filePath.length > 1024) {
    return res.status(400).json({ error: "Invalid file." });
  }

  try {
    const result = await agentRequest("agent:open", { filePath, action });
    res.json({ success: true });
  } catch (error) {
    res.status(503).json({ error: error.message });
  }
});

app.get("/api/guest-access", requireDjAuth, async (req, res) => {
  try {
    const links = [];

    for (const url of lanUrls()) {
      links.push({
        url,
        qr: await QRCode.toDataURL(url, {
          margin: 1,
          width: 280,
          errorCorrectionLevel: "M"
        })
      });
    }

    res.json({ links });
  } catch (error) {
    res.status(500).json({ error: "Could not create the guest QR code." });
  }
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const status = error.status || error.statusCode || 500;

  if (req.path.startsWith("/api/")) {
    return res.status(status >= 400 && status < 500 ? status : 500).json({
      error: status === 400 ? "Invalid request." : "Server error."
    });
  }

  res.status(500).type("text/plain").send("Server error.");
});

io.use((socket, next) => {
  const token = getCookie(socket.handshake.headers.cookie, COOKIE_NAME);

  if (!verifyToken(token)) {
    return next(new Error("DJ login required."));
  }

  next();
});

io.on("connection", socket => {
  socket.join("dj");
  socket.emit("requests-snapshot", requests);
  console.log("DJ dashboard connected:", socket.id);
});

// Secure connection for the Local DJ Agent
const agentNamespace = io.of("/agent");

agentNamespace.use((socket, next) => {
  const supplied = socket.handshake.auth?.token;
  const expected = process.env.AGENT_TOKEN;
  console.log("Agent token diagnostic:", {
    configured: Boolean(expected),
    length: expected?.length || 0,
    fingerprint: expected
      ? crypto.createHash("sha256").update(expected).digest("hex")
      : "MISSING"
  });

  if (
    !expected ||
    typeof supplied !== "string" ||
    supplied.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  ) {
    return next(new Error("Agent authentication failed."));
  }

  next();
});

agentNamespace.on("connection", socket => {
  agentSocket = socket;
  console.log("Local DJ Agent connected:", socket.id);

  socket.on("agent:library", data => {
    updateAgentLibrary(data);
    io.to("dj").emit("agent-status", {
      online: true,
      songCount: agentLibrary.songCount,
      folders: agentLibrary.folders.length
    });
  });

  socket.on("disconnect", () => {
    if (agentSocket === socket) agentSocket = null;

    io.to("dj").emit("agent-status", { online: false });
    console.log("Local DJ Agent disconnected:", socket.id);
  });

  io.to("dj").emit("agent-status", { online: true });

  // Ask the Agent for its current library and refresh active request matches.
  agentRequest("agent:get-library", {}, 15000)
    .then(data => {
      updateAgentLibrary(data);
      return Promise.all(requests
        .filter(item => ["pending", "approved", "playing"].includes(item.status))
        .map(async item => {
          try {
            const result = await agentRequest("agent:match", { title: item.title }, 10000);
            item.localMatches = Array.isArray(result.matches) ? result.matches.slice(0, 5) : [];
          } catch (error) {}
        }));
    })
    .then(() => {
      io.to("dj").emit("requests-snapshot", requests);
      io.to("dj").emit("agent-status", {
        online: true,
        songCount: agentLibrary.songCount,
        folders: agentLibrary.folders.length
      });
    })
    .catch(error => console.log("Agent initial sync:", error.message));
});

async function shutdown() {
  try {
    await persistRequests();
    if (USE_DATABASE) {
      const db = require("./database/db");
      await db.end();
    }
  } catch (error) {
    console.log("Could not save requests during shutdown:", error.message);
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", error => {
  console.log("Unhandled error:", error && error.message ? error.message : "unknown");
});

loadState()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`DJ Song Request Server running on port ${PORT}`);

      if (process.env.RENDER_EXTERNAL_URL) {
        console.log(`Guest page: ${process.env.RENDER_EXTERNAL_URL}`);
      } else {
        try {
          for (const url of lanUrls()) {
            console.log(`Guest page: ${url}`);
          }
        } catch (error) {
          console.log("Guest page: http://localhost:" + PORT + "/");
        }
      }

      // Music folders are scanned by the local DJ computer, not Render.
      if (!process.env.RENDER) {
        getMusicFiles().catch(error => {
          console.log("Music scan failed:", error.message);
        });
      }
    });
  })
  .catch(error => {
    console.error("Startup failed:", error.message);
    process.exit(1);
  });

server.on("error", error => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use.`);
  } else {
    console.error("Server error:", error.message);
  }
  process.exit(1);
});
