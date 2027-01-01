require("dotenv").config({ path: require("path").join(__dirname, "../.env") });

const { io } = require("socket.io-client");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");

const SERVER_URL = process.env.DJ_SERVER_URL || "https://dj-song-request-rija.onrender.com";
const AGENT_TOKEN = process.env.AGENT_TOKEN;
const FOLDERS_FILE = path.join(__dirname, "music-folders.json");

const AUDIO_EXTENSIONS = new Set([
  ".mp3", ".m4a", ".wav", ".aac", ".flac", ".ogg", ".aiff", ".alac", ".wma"
]);

const MAX_FILES = 100000;
const MAX_DEPTH = 15;

if (!AGENT_TOKEN) {
  console.error("AGENT_TOKEN missing in project .env");
  process.exit(1);
}

let folders = [];
let musicFiles = [];
let scannedAt = null;
let scanning = false;

function clean(value) {
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function normalize(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function loadFolders() {
  try {
    const data = JSON.parse(await fs.promises.readFile(FOLDERS_FILE, "utf8"));
    if (Array.isArray(data)) {
      folders = [...new Set(data.filter(item => typeof item === "string").map(item => path.resolve(item)))];
    }
  } catch {
    folders = [];
  }
}

async function saveFolders() {
  await fs.promises.mkdir(path.dirname(FOLDERS_FILE), { recursive: true });
  const temp = FOLDERS_FILE + ".tmp";
  await fs.promises.writeFile(temp, JSON.stringify(folders, null, 2));
  await fs.promises.rename(temp, FOLDERS_FILE);
}

function pickFolder() {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const command = windows ? "powershell.exe" : "osascript";
    const args = windows
      ? [
          "-NoProfile", "-STA", "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}"
        ]
      : ["-e", 'POSIX path of (choose folder with prompt "Select a music folder")'];

    execFile(command, args, { timeout: 120000 }, (error, stdout, stderr) => {
      if (error) {
        console.error("Folder picker error:", error.message);
        console.error("Folder picker stderr:", stderr || "(empty)");
        return reject(new Error(error.message));
      }
      if (!stdout || !stdout.trim()) {
        return reject(new Error("No folder was selected."));
      }
      resolve(stdout.trim());
    });
  });
}

async function addFolder(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 1024) {
    throw new Error("Invalid folder path.");
  }

  const folder = path.resolve(input.trim());

  if (folder === path.parse(folder).root) {
    throw new Error("Choose a music folder, not the whole disk.");
  }

  let stat;
  try {
    stat = await fs.promises.stat(folder);
  } catch {
    throw new Error("Selected folder not found.");
  }

  if (!stat.isDirectory()) throw new Error("Selected path is not a folder.");

  if (!folders.includes(folder)) folders.push(folder);
  await saveFolders();
  await scanLibrary();
  return librarySnapshot();
}

async function removeFolder(input) {
  const folder = path.resolve(String(input || ""));
  if (!folders.includes(folder)) throw new Error("Music folder not found.");

  folders = folders.filter(item => item !== folder);
  await saveFolders();
  await scanLibrary();
  return librarySnapshot();
}

async function scanOneFolder(root) {
  const results = [];
  const visited = new Set();

  async function walk(dir, depth) {
    if (results.length >= MAX_FILES || depth > MAX_DEPTH) return;

    let real;
    try {
      real = await fs.promises.realpath(dir);
    } catch {
      return;
    }

    if (visited.has(real)) return;
    visited.add(real);

    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= MAX_FILES) break;
      if (entry.name.startsWith(".")) continue;

      const full = path.join(dir, entry.name);

      try {
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isSymbolicLink()) {
          const stat = await fs.promises.stat(full);
          if (stat.isDirectory()) await walk(full, depth + 1);
          else if (stat.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            results.push(makeRecord(full, entry.name));
          }
        } else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          results.push(makeRecord(full, entry.name));
        }
      } catch {}

      if (results.length && results.length % 500 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }

  await walk(root, 0);
  return results;
}

function makeRecord(filePath, fileName) {
  const name = path.parse(fileName).name;
  return { name, path: filePath, norm: normalize(name), lower: name.toLowerCase() };
}

async function scanLibrary() {
  if (scanning) return;
  scanning = true;

  try {
    const all = [];
    for (const folder of folders) {
      const found = await scanOneFolder(folder);
      all.push(...found);
      if (all.length >= MAX_FILES) break;
    }
    musicFiles = all.slice(0, MAX_FILES);
    scannedAt = new Date().toISOString();
    console.log(`Music library scanned: ${musicFiles.length} songs in ${folders.length} folder(s).`);
  } finally {
    scanning = false;
  }
}

function findMatches(title) {
  const search = normalize(title);
  const words = String(title).toLowerCase().split(/\s+/).filter(word => word.length > 2);

  return musicFiles.map(file => {
    let score = 0;

    if (search && file.norm === search) score = 100;
    else if (search && (file.norm.includes(search) || search.includes(file.norm))) score = 80;
    else if (words.length) {
      const matched = words.filter(word => file.lower.includes(word));
      score = Math.round(matched.length / words.length * 100);
    }

    return { name: file.name, path: file.path, score };
  })
  .filter(item => item.score >= 40)
  .sort((a, b) => b.score - a.score)
  .slice(0, 5);
}

function librarySnapshot() {
  return {
    success: true,
    folders,
    details: folders.map(folder => ({ path: folder, exists: fs.existsSync(folder) })),
    songCount: musicFiles.length,
    scannedAt
  };
}

function isAllowedFile(input) {
  let real;
  try {
    real = fs.realpathSync(input);
  } catch {
    return null;
  }

  if (!AUDIO_EXTENSIONS.has(path.extname(real).toLowerCase())) return null;

  for (const folder of folders) {
    try {
      const root = fs.realpathSync(folder);
      const relative = path.relative(root, real);
      if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return real;
    } catch {}
  }

  return null;
}

function openFile(filePath, action) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    let command = windows ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
    let args = windows
      ? (action === "reveal" ? [`/select,${filePath}`] : [filePath])
      : (process.platform === "darwin"
          ? (action === "reveal" ? ["-R", filePath] : [filePath])
          : [filePath]);

    execFile(command, args, { timeout: 15000 }, error => {
      if (error && !(windows && action === "reveal")) return reject(error);
      resolve();
    });
  });
}

const socket = io(`${SERVER_URL}/agent`, {
  auth: { token: AGENT_TOKEN },
  reconnection: true,
  reconnectionDelay: 3000,
  reconnectionDelayMax: 30000,
  timeout: 20000
});

function reply(handler) {
  return async (payload, acknowledge) => {
    try {
      const result = await handler(payload || {});
      if (typeof acknowledge === "function") acknowledge({ success: true, ...result });
    } catch (error) {
      if (typeof acknowledge === "function") acknowledge({ success: false, error: error.message });
    }
  };
}

socket.on("connect", async () => {
  console.log("Connected securely to DJ Cloud.");
  console.log("Agent ID:", socket.id);

  try {
    await scanLibrary();
    socket.emit("agent:library", librarySnapshot());
  } catch (error) {
    console.log("Initial library scan failed:", error.message);
  }
});

socket.on("connect_error", error => {
  console.error("Connection error:", error.message);
});

socket.on("disconnect", reason => {
  console.log("Disconnected:", reason);
});

socket.on("agent:get-library", reply(async () => {
  return librarySnapshot();
}));

socket.on("agent:add-folder", reply(async data => {
  return await addFolder(data.folder);
}));

socket.on("agent:pick-folder", reply(async () => {
  console.log("Folder picker request received from dashboard.");
  const selected = await pickFolder();
  console.log("Folder selected:", selected);
  const result = await addFolder(selected);
  console.log("Folder added successfully.");
  return result;
}));

socket.on("agent:remove-folder", reply(async data => {
  return await removeFolder(data.folder);
}));

socket.on("agent:rescan", reply(async () => {
  await scanLibrary();
  return librarySnapshot();
}));

socket.on("agent:search", reply(async data => {
  if (!data.query || typeof data.query !== "string") throw new Error("Enter a song name.");
  if (scanning) throw new Error("Library scan is still running. Try again shortly.");
  return { matches: findMatches(clean(data.query)) };
}));

socket.on("agent:match", reply(async data => {
  if (!data.title || typeof data.title !== "string") return { matches: [] };
  if (scanning) return { matches: [] };
  return { matches: findMatches(clean(data.title)) };
}));

socket.on("agent:open", reply(async data => {
  if (!["play", "reveal"].includes(data.action)) throw new Error("Invalid file action.");

  const safePath = isAllowedFile(data.filePath);
  if (!safePath) throw new Error("That file is outside your music folders or no longer exists.");

  await openFile(safePath, data.action);
  return {};
}));

loadFolders().then(async () => {
  console.log(`Loaded ${folders.length} saved music folder(s).`);
}).catch(error => {
  console.error("Could not load saved folders:", error.message);
});
