/**
 * Your own Chromium browsers as the controlled window: detect installed ones, quit one gracefully
 * (it saves its session), reopen it with --remote-debugging-port and hand back a CDP URL.
 *
 * Chrome 136+ refuses remote debugging on its default profile. When a browser ignores the flag we
 * open a separate instance with its own profile under ~/.gofer/profiles/<id> instead, and
 * remember that for next time (no restart of your main window needed then).
 */
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const APP_SUPPORT = path.join(os.homedir(), "Library", "Application Support");
// ownProfile: Chrome 136+ (and Edge) never allow remote control of the main profile, so these open
// a separate instance straight away instead of pointlessly restarting your main window.
const KNOWN = [
  { id: "chrome", name: "Google Chrome", app: "Google Chrome.app", ownProfile: true, userDataDir: path.join(APP_SUPPORT, "Google", "Chrome") },
  { id: "chrome-beta", name: "Google Chrome Beta", app: "Google Chrome Beta.app", ownProfile: true, userDataDir: path.join(APP_SUPPORT, "Google", "Chrome Beta") },
  { id: "chrome-canary", name: "Google Chrome Canary", app: "Google Chrome Canary.app", ownProfile: true, userDataDir: path.join(APP_SUPPORT, "Google", "Chrome Canary") },
  { id: "arc", name: "Arc", app: "Arc.app" },
  { id: "dia", name: "Dia", app: "Dia.app" },
  { id: "brave", name: "Brave", app: "Brave Browser.app" },
  { id: "edge", name: "Microsoft Edge", app: "Microsoft Edge.app", ownProfile: true, userDataDir: path.join(APP_SUPPORT, "Microsoft Edge") },
  { id: "vivaldi", name: "Vivaldi", app: "Vivaldi.app" },
  { id: "opera", name: "Opera", app: "Opera.app" },
  { id: "comet", name: "Comet", app: "Comet.app" },
  { id: "chromium", name: "Chromium", app: "Chromium.app" },
];

const PROFILE_ROOT = path.join(os.homedir(), ".gofer", "profiles");
const SKIP_COPY = new Set([
  "Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "GrShaderCache", "GraphiteDawnCache", "ShaderCache", "Crashpad", "CacheStorage",
  "Service Worker", "IndexedDB", "File System", "blob_storage", "WebStorage",
  "Shared Dictionary", "Sessions", "Sessions_Encrypted", "MediaDeviceSalts",
  "SingletonLock", "SingletonSocket", "SingletonCookie", "LOCK", "Lockfile",
]);
const slugOf = (s) =>
  String(s || "profile")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "profile";

/** Existing Gofer profiles + native Chrome/Edge profiles on this Mac. */
function listProfiles(b) {
  const gofer = [];
  const legacyDir = path.join(PROFILE_ROOT, b.id);
  if (fs.existsSync(legacyDir)) {
    gofer.push({ id: "default", name: "Gofer profile", dir: legacyDir, source: null });
  }
  const prefix = `${b.id}--`;
  if (fs.existsSync(PROFILE_ROOT)) {
    for (const entry of fs.readdirSync(PROFILE_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const slug = entry.name.slice(prefix.length);
      const dir = path.join(PROFILE_ROOT, entry.name);
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, "gofer-profile.json"), "utf8")); } catch {}
      gofer.push({ id: slug, name: meta.name || slug, dir, source: meta.source || null });
    }
  }
  const native = [];
  if (b.userDataDir) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(b.userDataDir, "Local State"), "utf8"));
      const cache = state?.profile?.info_cache || {};
      for (const [dirName, info] of Object.entries(cache)) {
        if (!fs.existsSync(path.join(b.userDataDir, dirName))) continue;
        const name = String(info?.name || dirName).trim();
        const detail = String(info?.user_name || info?.gaia_name || "").trim();
        const existing = gofer.find((g) => g.source === dirName);
        native.push({
          dir: dirName,
          name,
          detail: detail && detail.toLowerCase() !== name.toLowerCase() ? detail : "",
          clonedId: existing?.id || null,
        });
      }
    } catch {}
  }
  return { gofer, native };
}

function uniqueSlug(browserId, base) {
  let slug = slugOf(base);
  for (let i = 2; fs.existsSync(path.join(PROFILE_ROOT, `${browserId}--${slug}`)); i++) {
    slug = `${slugOf(base)}-${i}`;
  }
  return slug;
}

/** Create a brand-new empty Gofer profile folder. */
function createProfile(b, name = "") {
  const existingCount = listProfiles(b).gofer.length;
  const label = String(name || "").trim() || `Profile ${existingCount + 1}`;
  const slug = uniqueSlug(b.id, label);
  const dir = path.join(PROFILE_ROOT, `${b.id}--${slug}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "gofer-profile.json"), JSON.stringify({ name: label, source: null, createdAt: new Date().toISOString() }, null, 2));
  return { id: slug, name: label, dir };
}

/** Copy one file or folder asynchronously (APFS copy-on-write on macOS = instant, zero main-thread lag). */
async function copyItemAsync(srcPath, destPath) {
  if (process.platform === "darwin") {
    const r = await run("cp", ["-cR", srcPath, destPath], 30000);
    if (r.ok) return;
  }
  await fs.promises.cp(srcPath, destPath, {
    recursive: true,
    errorOnExist: false,
    force: true,
    filter: (p) => {
      const base = path.basename(p);
      return !SKIP_COPY.has(base) && !base.endsWith(".tmp");
    },
  }).catch(() => {});
}

/** Copy a real Chrome/Edge profile into a separate Gofer user-data-dir asynchronously (skips caches & lock files). */
async function cloneNativeProfile(b, nativeDir, name = "") {
  if (!b.userDataDir) throw new Error(`${b.name} has no native profile directory to copy`);
  const src = path.join(b.userDataDir, nativeDir);
  if (!fs.existsSync(src)) throw new Error(`Profile "${nativeDir}" not found`);
  const label = String(name || nativeDir).trim();
  const slug = uniqueSlug(b.id, label);
  const dir = path.join(PROFILE_ROOT, `${b.id}--${slug}`);
  const destDefault = path.join(dir, "Default");
  await fs.promises.mkdir(destDefault, { recursive: true });
  const entries = await fs.promises.readdir(src, { withFileTypes: true });
  // Copy top-level entries in small parallel batches so Electron's UI stays completely responsive.
  const wanted = entries.filter((e) => !SKIP_COPY.has(e.name) && !e.name.endsWith(".tmp"));
  for (let i = 0; i < wanted.length; i += 6) {
    await Promise.all(
      wanted.slice(i, i + 6).map((e) => copyItemAsync(path.join(src, e.name), path.join(destDefault, e.name))),
    );
  }
  await fs.promises.writeFile(path.join(dir, "gofer-profile.json"), JSON.stringify({ name: label, source: nativeDir, createdAt: new Date().toISOString() }, null, 2));
  return { id: slug, name: label, dir };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// `open` passes our environment on; never leak Electron's run-as-node switch into a browser.
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
};

function run(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env: cleanEnv() }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) }));
  });
}

function installedBrowsers() {
  if (process.platform !== "darwin") return []; // attaching to Dia/Arc/Chrome is macOS-only for now
  const dirs = ["/Applications", path.join(os.homedir(), "Applications")];
  const out = [];
  for (const b of KNOWN) {
    const dir = dirs.find((d) => fs.existsSync(path.join(d, b.app)));
    if (dir) out.push({ ...b, path: path.join(dir, b.app) });
  }
  return out;
}

/** PIDs of the browser's main process (helpers live under Contents/Frameworks, not MacOS). */
async function mainPids(b) {
  const r = await run("pgrep", ["-f", `^${b.path.replace(/[.+]/g, "\\$&")}/Contents/MacOS/`]);
  return r.stdout.split("\n").map(Number).filter(Boolean);
}

async function isRunning(b) {
  return (await mainPids(b)).length > 0;
}

async function waitFor(fn, ms, every = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(every);
  }
  return false;
}

/** Graceful quit (AppleScript, like ⌘Q, so the session is saved); SIGTERM if that is refused. */
async function quit(b) {
  if (!(await isRunning(b))) return;
  await run("osascript", ["-e", `tell application "${b.path}" to quit`], 8000);
  if (await waitFor(async () => !(await isRunning(b)), 12000)) return;
  for (const pid of await mainPids(b)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (!(await waitFor(async () => !(await isRunning(b)), 8000))) throw new Error(`${b.name} didn't quit. Close it yourself and try again.`);
}

function launch(b, args, { newInstance = false } = {}) {
  const child = spawn("open", [...(newInstance ? ["-n"] : []), "-a", b.path, "--args", ...args], { env: cleanEnv(), stdio: "ignore", detached: true });
  child.unref();
}

async function debugReady(port, ms = 800) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ms) });
    return res.ok;
  } catch {
    return false;
  }
}

function portTaken(port, host) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    s.setTimeout(400, () => (s.destroy(), resolve(false)));
  });
}

/** A port nothing listens on, on IPv4 or IPv6 (a busy 127.0.0.1 makes Chrome bind ::1 only). */
async function freePort(start = 9333) {
  for (let p = start; p < start + 50; p++) {
    if (!(await portTaken(p, "127.0.0.1")) && !(await portTaken(p, "::1"))) return p;
  }
  throw new Error("No free port for remote debugging");
}

/** Port of an already-running separate-profile instance for `profileDir`, if any. */
async function existingProfilePort(profileDir) {
  try {
    const raw = fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").trim();
    const p = Number(raw.split(/\s+/)[0]);
    if (Number.isFinite(p) && p > 0 && (await debugReady(p, 1500))) return p;
  } catch {}
  const r = await run("pgrep", ["-fl", "--", `--user-data-dir=${profileDir}`]);
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/--remote-debugging-port=(\d+)/);
    if (!m) continue;
    const p = Number(m[1]);
    if (Number.isFinite(p) && p > 0 && (await debugReady(p, 1500))) return p;
  }
  return null;
}

/**
 * Connect to browser `b`. `prev` is what we remembered last time ({ port, separate, profileId, profileName, profileDir }).
 * `profile` selects a specific separate profile:
 *   - { kind: "gofer", id, name, dir }   reuse an existing Gofer profile
 *   - { kind: "native", dir, name }      clone (or reuse existing clone of) a native Chrome/Edge profile
 *   - { kind: "new", name }              create a brand-new blank Gofer profile
 * `allowRestart`: may quit a running instance (only when the user chose this explicitly).
 * Resolves { cdpUrl, port, separate, profileId?, profileName?, profileDir? } or throws.
 */
async function connect(b, { prev = null, profile = null, allowRestart = false, onProgress = () => {} } = {}) {
  // A busy browser (many tabs) can take a few seconds to answer; don't mistake that for "not running".
  const remembered = async () => {
    for (let i = 0; i < 3; i++) if (await debugReady(prev.port, 3000)) return true;
    return false;
  };
  if (!profile && prev?.port && (await remembered())) {
    return {
      cdpUrl: `http://127.0.0.1:${prev.port}`,
      port: prev.port,
      separate: Boolean(prev.separate),
      profileId: prev.profileId || null,
      profileName: prev.profileName || null,
      profileDir: prev.profileDir || null,
    };
  }

  const resolveSeparate = async () => {
    if (profile?.kind === "new") return createProfile(b, profile.name);
    if (profile?.kind === "native") {
      const existing = listProfiles(b).gofer.find((g) => g.source === profile.dir);
      if (existing) return existing;
      onProgress(`Copying "${profile.name || profile.dir}" into a Gofer profile…`);
      return await cloneNativeProfile(b, profile.dir, profile.name);
    }
    if (profile?.kind === "gofer" && profile.dir) return { id: profile.id || "default", name: profile.name || "Gofer profile", dir: profile.dir };
    if (prev?.profileDir && fs.existsSync(prev.profileDir)) {
      return { id: prev.profileId || "default", name: prev.profileName || "Gofer profile", dir: prev.profileDir };
    }
    return { id: "default", name: "Gofer profile", dir: path.join(PROFILE_ROOT, b.id) };
  };

  const startSeparate = async () => {
    const prof = await resolveSeparate();
    const profileDir = prof.dir;
    fs.mkdirSync(profileDir, { recursive: true });
    // If a Gofer-profile instance of this browser is already open (e.g. from an earlier switch),
    // reuse its debugging port instead of spawning another window against the same locked profile.
    const livePort = await existingProfilePort(profileDir);
    if (livePort) {
      return { cdpUrl: `http://127.0.0.1:${livePort}`, port: livePort, separate: true, profileId: prof.id, profileName: prof.name, profileDir };
    }
    const port = await freePort();
    onProgress(`Opening ${b.name} (${prof.name})…`);
    launch(b, [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check"], { newInstance: true });
    if (!(await waitFor(() => debugReady(port), 15000, 400))) throw new Error(`${b.name} didn't accept remote control`);
    return { cdpUrl: `http://127.0.0.1:${port}`, port, separate: true, profileId: prof.id, profileName: prof.name, profileDir };
  };

  if (profile || prev?.separate || b.ownProfile) return startSeparate();

  const port = await freePort();

  if (await isRunning(b)) {
    if (!allowRestart) throw new Error(`${b.name} is open without remote control. Pick it again in the browser menu to restart it.`);
    onProgress(`Quitting ${b.name}…`);
    await quit(b);
    await sleep(600);
  }
  onProgress(`Starting ${b.name} with remote control…`);
  // Dia only reports some tabs' URLs to AppleScript if it may run JavaScript there (read-only use:
  // the bar asks which tab you're on).
  launch(b, [`--remote-debugging-port=${port}`, ...(b.id === "dia" ? ["--enable-applescript-javascript"] : [])]);
  if (await waitFor(() => debugReady(port), 12000, 400)) return { cdpUrl: `http://127.0.0.1:${port}`, port, separate: false };

  // The browser is up but ignored the flag on its main profile (Chrome 136+ policy).
  onProgress(`${b.name} blocks remote control of your main profile…`);
  return startSeparate();
}

module.exports = { installedBrowsers, connect, isRunning, listProfiles, createProfile, cloneNativeProfile };
