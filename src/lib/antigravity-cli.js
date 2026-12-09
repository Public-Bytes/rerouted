"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify, stripVTControlCharacters } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const exec = promisify(execFile);
const INSTALL = "Install the Google Antigravity CLI (agy) on the machine running ReRouted, then try again.";
const SIGN_IN = "Reconnect this account to the Antigravity CLI.";
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const LEVEL_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;
const MODEL_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/i;
const CLI_LOOKUP_MS = 15_000;
const LOGIN_TTL = 10 * 60_000;

function binary() {
  const override = process.env.REROUTED_AGY_BIN;
  const candidates = override ? [override] : [
    path.join(os.homedir(), ".local", "bin", "agy"),
    ...String(process.env.PATH || "").split(path.delimiter).filter(path.isAbsolute).map((dir) => path.join(dir, "agy")),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {}
  }
  throw new Error(INSTALL);
}

function workingDir(home) {
  const cwd = path.join(home, "workspace");
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return cwd;
}

function cliEnvironment(home) {
  const env = {
    HOME: home,
    PATH: process.env.PATH || "/usr/bin:/bin",
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    TERM: "xterm",
  };
  for (const name of ["LANG", "LC_ALL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function processOptions(home, signal) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw new Error(SIGN_IN);
  return { cwd: home, env: cliEnvironment(home), signal };
}

async function run(home, args, signal) {
  const bounded = AbortSignal.timeout(CLI_LOOKUP_MS);
  const options = processOptions(home, signal ? AbortSignal.any([signal, bounded]) : bounded);
  return exec(binary(), args, { ...options, maxBuffer: 256 * 1024 });
}

function modelList(output) {
  const models = new Map();
  for (const line of stripVTControlCharacters(String(output || "")).split(/\r?\n/)) {
    const match = /^\s*(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match || match[1].length > 100 || !MODEL_ID.test(match[1])) continue;
    const [, id, label] = match;
    const name = label.replace(/\s*\((minimal|low|medium|high|xhigh|max)\)$/i, "");
    const base = id.replace(LEVEL_SUFFIX, "");
    if (!models.has(base)) models.set(base, { id: base, name, enabled: true, antigravityIds: [] });
    const group = models.get(base);
    if (!group.antigravityIds.includes(id)) group.antigravityIds.push(id);
  }
  return [...models.values()];
}

async function discoverModels(provider, { signal } = {}) {
  const { stdout } = await run(provider.cliHome, ["models"], signal);
  const models = modelList(stdout);
  if (!models.length) throw new Error("Antigravity CLI returned no models. Check the Google sign-in and try again.");
  return { models };
}

function variantFor(provider, id, effort) {
  const model = provider.models?.find((entry) => entry.id === id || entry.antigravityIds?.includes(id));
  const ids = model?.antigravityIds || [];
  if (id !== model?.id || ids.includes(id + "-" + effort)) {
    return id !== model?.id ? id : id + "-" + effort;
  }
  return ids.find((variant) => variant === id + "-medium") ||
    ids.find((variant) => variant === id) ||
    LEVELS.map((level) => id + "-" + level).find((variant) => ids.includes(variant)) || id;
}

function googleUrl(output) {
  for (const match of output.matchAll(/https:\/\/accounts\.google\.com\/[^\s\x07\x1b<>"']+/g)) {
    try {
      const url = new URL(match[0]);
      if (url.origin === "https://accounts.google.com" && url.pathname.startsWith("/o/oauth2/")) return url.toString();
    } catch {}
  }
  return null;
}

function stop(child) {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.end();
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {}
}

async function removeProfile(root, home) {
  if (typeof home !== "string" || path.dirname(home) !== root || !/^[0-9a-f-]{36}$/.test(path.basename(home))) return;
  await fs.promises.rm(home, { recursive: true, force: true }).catch(() => {});
}

// BSD script requires terminal input. Expect supplies a terminal to agy while
// ReRouted exchanges the Google code over ordinary child-process pipes.
const MAC_TERMINAL = `
log_user 0
spawn -noecho $env(REROUTED_AGY_PATH)
set cli [exp_open -leaveopen -i $spawn_id]
foreach channel [list stdin stdout $cli] {
  fconfigure $channel -blocking 0 -buffering none -translation binary
}
fileevent $cli readable {
  puts -nonewline stdout [read $cli]
  if {[eof $cli]} {set done 1}
}
fileevent stdin readable {
  if {[eof stdin]} {set done 1} else {puts -nonewline $cli [read stdin]}
}
vwait done
catch {close $cli}
exit
`;

function createLogin(profileRoot) {
  let pending;
  const cancellation = (keep = false) => {
    const session = pending;
    pending = undefined;
    if (!session) return;
    clearTimeout(session.timer);
    stop(session.child);
    if (!keep) {
      session.child.once("close", () => { void removeProfile(profileRoot, session.home); });
      if (session.exited) void removeProfile(profileRoot, session.home);
    }
  };

  async function start() {
    cancellation();
    const agy = binary();
    const home = path.join(profileRoot, crypto.randomUUID());
    const options = { ...processOptions(home), cwd: workingDir(home) };
    const mac = process.platform === "darwin";
    const command = mac ? "/usr/bin/expect" : "/usr/bin/script";
    const args = mac
      ? ["-c", MAC_TERMINAL]
      : ["-q", "-e", "-f", "-c", 'exec "$REROUTED_AGY_PATH"', "/dev/null"];
    const child = spawn(command, args, {
      ...options,
      env: { ...options.env, REROUTED_AGY_PATH: agy, SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22" },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const session = { child, home, output: "", chosen: false, exited: false, completing: false };
    pending = session;
    session.timer = setTimeout(() => cancellation(), LOGIN_TTL);
    session.timer.unref?.();
    child.stdin.on("error", () => {});
    child.on("error", () => { session.exited = true; });
    child.on("close", () => { session.exited = true; });
    const collect = (bytes) => {
      session.output = (session.output + bytes).slice(-32_000);
      if (!session.chosen && stripVTControlCharacters(session.output).includes("Select login method")) {
        session.chosen = true;
        child.stdin.write("\r");
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const until = Date.now() + 15_000;
    while (pending === session && !session.exited && Date.now() < until) {
      const authUrl = googleUrl(session.output);
      if (authUrl) return { authUrl, needsPaste: true };
      await delay(75);
    }
    if (pending === session) cancellation();
    throw new Error("Antigravity CLI did not open Google sign-in. Restart sign-in and try again.");
  }

  async function complete(code) {
    const session = pending;
    if (!session || session.exited || session.completing) throw new Error("Start a new Antigravity sign-in first.");
    const value = String(code || "").trim();
    if (!/^[A-Za-z0-9._~#:/+=-]{4,2048}$/.test(value)) throw new Error("Paste the authorization code shown by Google.");
    session.completing = true;
    session.child.stdin.write(value + "\r");
    try {
      const until = Date.now() + 30_000;
      while (pending === session && Date.now() < until) {
        await delay(700);
        const details = await discoverModels({ cliHome: session.home }, { signal: AbortSignal.timeout(4000) }).catch(() => null);
        if (pending !== session) break;
        if (details) {
          cancellation(true);
          return { type: "antigravity", name: "Antigravity", cliHome: session.home, ...details };
        }
        if (session.exited || /Got an error:|verification failed|Access denied/i.test(stripVTControlCharacters(session.output))) break;
      }
    } finally {
      if (pending === session) cancellation();
    }
    throw new Error("Google did not finish the Antigravity sign-in or return a model list. Start sign-in again.");
  }

  return { start, complete, cancel: cancellation };
}

module.exports = {
  binary,
  createLogin,
  discoverModels,
  modelList,
  processOptions,
  removeProfile,
  run,
  stop,
  variantFor,
};
