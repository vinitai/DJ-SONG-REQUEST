const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const port = 3999;
const password = "smoke-test-password";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dj-song-request-"));
const dataDir = path.join(root, "data");
const musicDir = path.join(root, "music");
const outsideDir = path.join(root, "outside");
const foldersFile = path.join(root, "folders.json");
const projectRoot = path.join(__dirname, "..");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(musicDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(foldersFile, "[]");
fs.writeFileSync(path.join(dataDir, "requests.json"), "{");
fs.writeFileSync(path.join(musicDir, "Believer.mp3"), "test");
fs.writeFileSync(path.join(outsideDir, "Secret.mp3"), "test");

const child = spawn(process.execPath, ["server.js"], {
  cwd: projectRoot,
  env: {
    ...process.env,
    DATABASE_URL: "",
    PORT: String(port),
    HOST: "127.0.0.1",
    DATA_DIR: dataDir,
    FOLDERS_FILE: foldersFile,
    DJ_PASSWORD: password,
    DISABLE_FILE_OPEN: "1",
    TRUST_PROXY: ""
  },
  stdio: ["ignore", "pipe", "pipe"]
});

let logs = "";
child.stdout.on("data", chunk => {
  logs += chunk;
});
child.stderr.on("data", chunk => {
  logs += chunk;
});

function redact(text) {
  return String(text).split(password).join("[redacted]");
}

function request(method, urlPath, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload)
            }
          : {}),
        ...(cookie ? { Cookie: cookie } : {})
      }
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (error) {
          json = null;
        }
        resolve({
          status: response.statusCode,
          headers: response.headers,
          text,
          json
        });
      });
    });

    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForServer() {
  const started = Date.now();

  while (Date.now() - started < 8000) {
    if (child.exitCode != null) {
      throw new Error("Server exited early:\n" + redact(logs));
    }

    try {
      const response = await request("GET", "/api/health");
      if (response.status === 200 && response.json && response.json.ok) return;
    } catch (error) {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }

  throw new Error("Server did not start:\n" + redact(logs));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function cookieFrom(response) {
  const raw = response.headers["set-cookie"];
  const line = Array.isArray(raw) ? raw[0] : raw;
  assert(line && line.includes("dj_auth="), "Login did not set an auth cookie.");
  assert(line.includes("HttpOnly"), "Auth cookie is not marked HttpOnly.");
  return line.split(";")[0];
}

async function main() {
  await waitForServer();

  const home = await request("GET", "/");
  assert(home.status === 200 && home.text.includes("DJ SONG REQUEST"), "Guest page did not load.");

  const dashboard = await request("GET", "/dj.html");
  assert(dashboard.status === 302, "DJ dashboard should require login.");

  const hiddenRequests = await request("GET", "/api/requests");
  assert(hiddenRequests.status === 401, "Request list should be private.");

  const missing = await request("POST", "/api/request", { body: {} });
  assert(missing.status === 400, "Empty request should be rejected.");

  const badLink = await request("POST", "/api/request", {
    body: {
      guestName: "Asha",
      title: "Test Song",
      url: "https://evil.example/watch?v=dQw4w9WgXcQ"
    }
  });
  assert(badLink.status === 400, "Non-YouTube links should be rejected.");

  const wrongLogin = await request("POST", "/api/dj-login", {
    body: { password: "not-the-password" }
  });
  assert(wrongLogin.status === 401, "Wrong password should be rejected.");

  const login = await request("POST", "/api/dj-login", {
    body: { password }
  });
  assert(login.status === 200, "Correct password should log in.");
  const cookie = cookieFrom(login);

  const created = await request("POST", "/api/request", {
    body: {
      guestName: "Asha",
      title: "Believer",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      message: "For the dance floor"
    }
  });
  assert(created.status === 200, "Valid request should be accepted.");
  assert(!created.text.includes(musicDir), "Guest response leaked a local file path.");
  assert(created.json.request && created.json.request.position === 1, "Queue position missing.");

  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "requests.json"), "utf8"));
  assert(saved.requests.some(item => item.title === "Believer"), "Request was not saved.");
  assert(
    fs.readdirSync(dataDir).some(name => name.startsWith("requests.json.corrupt-")),
    "Damaged request history was not moved aside."
  );

  const status = await request("GET", "/api/requests/" + created.json.request.id + "/public");
  assert(status.status === 200 && status.json.status === "pending", "Guest could not see request status.");
  assert(!status.text.includes("localMatches"), "Public status leaked local matches.");

  const duplicate = await request("POST", "/api/request", {
    body: {
      guestName: "Rohan",
      title: "Believer again",
      url: "https://youtu.be/dQw4w9WgXcQ"
    }
  });
  assert(duplicate.status === 409, "Duplicate queue song should be rejected.");

  const second = await request("POST", "/api/request", {
    body: {
      guestName: "Rohan",
      title: "Another Song",
      url: "https://music.youtube.com/watch?v=abc123XYZ_Q"
    }
  });
  assert(second.status === 200, "A second YouTube link should be accepted.");

  const playFirst = await request("POST", "/api/requests/" + created.json.request.id + "/status", {
    cookie,
    body: { status: "playing" }
  });
  assert(playFirst.status === 200 && playFirst.json.request.status === "playing", "Could not mark a song as playing.");

  const playSecond = await request("POST", "/api/requests/" + second.json.request.id + "/status", {
    cookie,
    body: { status: "playing" }
  });
  assert(playSecond.status === 200, "Could not switch the playing song.");

  const queue = await request("GET", "/api/requests", { cookie });
  const first = queue.json.find(item => item.id === created.json.request.id);
  const next = queue.json.find(item => item.id === second.json.request.id);
  assert(first.status === "approved", "The previous playing song should return to the queue.");
  assert(next.status === "playing", "Only one song should be playing.");

  const board = await request("GET", "/api/board");
  assert(board.json.nowPlaying.title === "Another Song", "Public board is missing the current song.");
  assert(!board.text.includes(musicDir) && !board.text.includes("localMatches"), "Public board leaked private data.");

  const blocked = await request("POST", "/api/music/open", {
    cookie,
    body: { action: "play", filePath: path.join(outsideDir, "Secret.mp3") }
  });
  assert(blocked.status === 503, "Offline Agent should reject file-open requests.");

  const rootFolder = await request("POST", "/api/music-folders", {
    cookie,
    body: { folder: "/" }
  });
  assert(rootFolder.status === 400, "The whole disk should not be a music folder.");

  const added = await request("POST", "/api/music-folders", {
    cookie,
    body: { folder: musicDir }
  });
  assert(added.status === 503, "Offline Agent should reject folder-add requests.");

  const opened = await request("POST", "/api/music/open", {
    cookie,
    body: { action: "reveal", filePath: path.join(musicDir, "Believer.mp3") }
  });
  assert(opened.status === 503, "Offline Agent should reject file-reveal requests.");

  const guestAccess = await request("GET", "/api/guest-access", { cookie });
  assert(
    guestAccess.status === 200 &&
      guestAccess.json.links[0].qr.startsWith("data:image/png"),
    "Guest QR code was not created."
  );

  const removed = await request("DELETE", "/api/requests/" + created.json.request.id, { cookie });
  assert(removed.status === 200, "DJ should be able to remove a request.");

  const gone = await request("GET", "/api/requests/" + created.json.request.id + "/public");
  assert(gone.status === 404, "Removed request is still public.");

  console.log("Smoke test passed.");
}

main()
  .catch(error => {
    console.error(redact(error && error.stack ? error.stack : error));
    if (logs) console.error(redact(logs));
    process.exitCode = 1;
  })
  .finally(() => {
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode == null) child.kill("SIGKILL");
      fs.rmSync(root, { recursive: true, force: true });
    }, 500);
  });
