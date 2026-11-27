#!/usr/bin/env node
/**
 * pi-design CLI — open a design board in the browser, block on the human's
 * annotations, and print them as JSON for the agent.
 *
 *   node scripts/pi-design.ts open <file|dir>... [--title <t>] [--round <n>] [--no-open]
 *   node scripts/pi-design.ts await [--timeout-ms <n>]
 *   node scripts/pi-design.ts status
 *   node scripts/pi-design.ts end
 *   node scripts/pi-design.ts stop
 *   node scripts/pi-design.ts server [--port <n>]
 *
 * `open` returns immediately (the server is detached). `await` long-polls and
 * prints the feedback JSON on stdout, so the agent gets the human's marks as
 * the result of a single bash call. Progress goes to stderr to keep stdout
 * parseable.
 *
 * Nothing is written into the project: sessions and rounds live under
 * ~/.pi/agent/design-canvas (override with PI_DESIGN_STATE_DIR).
 */

import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  browserPreference,
  isSessionId,
  normalizeFeedback,
  parseRegCommand,
  parseRegProgId,
  parseWindowsBrowserCommand,
  pickAwaitSession,
  normalizeVariants,
  roundFile,
  summarizeFeedback,
  type BrowserPreference,
  type DesignFeedback,
  type Variant,
} from "../lib/core.ts";
import { injectBase, injectOverlay, renderBoardHtml, variantRoutes } from "../lib/board.ts";

const DEFAULT_PORT = 4519;
const DEFAULT_AWAIT_MS = 120000;
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 256 * 1024;

interface Session {
  id: string;
  title: string;
  round: number;
  variants: Variant[];
  createdAt: string;
  /** A feedback round the agent has not claimed with `await` yet. */
  pendingRound?: number | null;
  endedAt?: string;
}

interface Waiter {
  key: string;
  resolve: (feedback: DesignFeedback) => void;
  timer: NodeJS.Timeout;
}

const VERSION = readVersion();

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
    return String(pkg.version || "0");
  } catch {
    return "0";
  }
}

function stateDir(): string {
  return process.env.PI_DESIGN_STATE_DIR?.trim() || join(homedir(), ".pi", "agent", "pi-design");
}

function sessionsDir(): string {
  return join(stateDir(), "sessions");
}

function serverPort(): number {
  const raw = process.env.PI_DESIGN_PORT;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : DEFAULT_PORT;
}

function log(message: string): void {
  process.stderr.write(`[pi-design] ${message}\n`);
}

function output(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

// --- session store (files, outside the project) -----------------------------

function sessionFile(id: string): string {
  return join(sessionsDir(), `${id}.json`);
}

function readSession(id: string): Session | null {
  if (!isSessionId(id)) return null;
  try {
    return JSON.parse(readFileSync(sessionFile(id), "utf8")) as Session;
  } catch {
    return null;
  }
}

function writeSession(session: Session): void {
  mkdirSync(sessionsDir(), { recursive: true });
  writeFileSync(sessionFile(session.id), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

function listSessions(): Session[] {
  try {
    return readdirSync(sessionsDir())
      .filter((name) => name.endsWith(".json"))
      .map((name) => readSession(name.slice(0, -5)))
      .filter((session): session is Session => Boolean(session))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  } catch {
    return [];
  }
}

function newSessionId(): string {
  return randomBytes(6).toString("hex");
}

function currentSession(): Session | null {
  return listSessions().find((session) => !session.endedAt) ?? null;
}

// --- variant resolution -----------------------------------------------------

function isHtml(file: string): boolean {
  const ext = extname(file).toLowerCase();
  return ext === ".html" || ext === ".htm";
}

function expandTargets(targets: string[]): string[] {
  const files: string[] = [];
  for (const target of targets) {
    const absolute = resolve(process.cwd(), target);
    if (!existsSync(absolute)) throw new Error(`no such file or directory: ${target}`);
    if (!statSync(absolute).isDirectory()) {
      files.push(absolute);
      continue;
    }
    const html = readdirSync(absolute)
      .filter((name) => isHtml(name))
      .sort()
      .map((name) => join(absolute, name));
    if (html.length === 0) throw new Error(`no HTML files in ${target}`);
    files.push(...html);
  }
  return [...new Set(files)];
}

/**
 * Variants live in the repository's `.design/` folder, which is scratch: the
 * tool never edits a .gitignore, it only points at it once.
 */
function designDirHint(files: string[]): string | null {
  const inside = files.find((file) => /[\\/]\.design[\\/]/.test(file));
  if (!inside) return null;
  let dir = dirname(inside);
  for (let depth = 0; depth < 12; depth++) {
    if (existsSync(join(dir, ".git"))) {
      const ignoreFile = join(dir, ".gitignore");
      const lines = existsSync(ignoreFile)
        ? readFileSync(ignoreFile, "utf8")
            .split(/\r?\n/)
            .map((line) => line.trim())
        : [];
      const ignored = lines.some((line) => line === ".design/" || line === ".design" || line === "/.design/");
      return ignored
        ? null
        : `tip: agregá .design/ a ${ignoreFile} — las iteraciones son scratch, el estado vive en ${stateDir()}`;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// --- browser -----------------------------------------------------------------

function chromeCandidates(): string[] {
  const env = process.env;
  const candidates: string[] = [];
  const local = env.LOCALAPPDATA || "";
  const pf = env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
  if (platform() === "win32") {
    candidates.push(
      join(pf, "Google/Chrome/Application/chrome.exe"),
      join(pf86, "Google/Chrome/Application/chrome.exe"),
      join(local, "Google/Chrome/Application/chrome.exe"),
      join(pf86, "Microsoft/Edge/Application/msedge.exe"),
      join(pf, "Microsoft/Edge/Application/msedge.exe"),
    );
    // A Playwright cache is a perfectly good app window and is common on dev boxes.
    try {
      for (const entry of readdirSync(join(local, "ms-playwright"))) {
        if (!entry.startsWith("chromium-")) continue;
        candidates.push(join(local, "ms-playwright", entry, "chrome-win64", "chrome.exe"));
        candidates.push(join(local, "ms-playwright", entry, "chrome-win", "chrome.exe"));
      }
    } catch {
      /* no playwright cache */
    }
  } else if (platform() === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return candidates.filter(Boolean);
}

function findChrome(): string | null {
  for (const candidate of chromeCandidates()) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * System browser launcher: on Windows the real handler is resolved from the
 * registry, everywhere else the platform opener. No shell interpolation: the
 * URL only ever travels as an argv element.
 */
// Registry paths are assembled from segments so no escape sequence can eat a
// backslash on its way through the file.
const BS = String.fromCharCode(92);
const HKCR = "HKCR" + BS;
const COMMAND_TAIL = ["shell", "open", "command"].join(BS);
const USER_CHOICE_KEY = [
  "HKCU",
  "Software",
  "Microsoft",
  "Windows",
  "Shell",
  "Associations",
  "UrlAssociations",
  "http",
  "UserChoice",
].join(BS);

function openDefaultBrowser(url: string): { opened: boolean; how: string } {
  // Windows: resolve the real handler from the registry and launch it
  // ourselves, so `how` names the browser that actually opened.
  if (platform() === "win32") {
    try {
      const progId = parseRegProgId(
        execFileSync("reg", ["query", USER_CHOICE_KEY], { encoding: "utf8", windowsHide: true }),
      );
      const commandLine = progId
        ? parseRegCommand(
            execFileSync("reg", ["query", HKCR + progId + BS + COMMAND_TAIL, "/ve"], {
              encoding: "utf8",
              windowsHide: true,
            }),
          )
        : null;
      const command = commandLine ? parseWindowsBrowserCommand(commandLine, url) : null;
      if (command) {
        const child = spawn(command.exe, command.args, { detached: true, stdio: "ignore", shell: false, windowsHide: false });
        child.on("error", () => {});
        child.unref();
        const label = basename(command.exe).replace(/\.exe$/i, "");
        return { opened: true, how: `default-browser:${label}${progId ? `(${progId})` : ""}` };
      }
    } catch {
      /* registry lookup failed: fall through to the shell launcher */
    }
  }
  try {
    const [cmd, args] =
      platform() === "win32"
        ? ["powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `Start-Process '${url}'`]]
        : platform() === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore", shell: false, windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return { opened: true, how: `default-browser(spawn):${platform()}` };
  } catch (error) {
    return { opened: false, how: `failed:${(error as Error).message}` };
  }
}

/** Chrome/Edge in app mode: no tabs, own profile, own window size. */
function openChromeApp(url: string): { opened: boolean; how: string } {
  const chrome = findChrome();
  if (!chrome) return { opened: false, how: "chrome-not-found" };
  try {
    const profile = join(stateDir(), "chrome-profile");
    mkdirSync(profile, { recursive: true });
    const child = spawn(
      chrome,
      [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        "--window-size=1440,960",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=Translate",
      ],
      { detached: true, stdio: "ignore", shell: false, windowsHide: false },
    );
    child.on("error", () => {});
    child.unref();
    return { opened: true, how: `chrome-app:${basename(chrome)}` };
  } catch (error) {
    return { opened: false, how: `failed:${(error as Error).message}` };
  }
}

/**
 * Launches the board. Default is the system browser: most people already have
 * one open and do not want a second, separate Chrome just for a review board.
 * `--browser chrome` (or PI_DESIGN_BROWSER=chrome) opts into app mode.
 */
function openUrl(url: string, preference: BrowserPreference): { opened: boolean; how: string } {
  if (preference === "chrome") {
    const app = openChromeApp(url);
    if (app.opened) return app;
    log(`chrome no está disponible (${app.how}); abro el navegador por defecto`);
  }
  return openDefaultBrowser(url);
}

// --- client side of the local server ----------------------------------------

function serverInfoFile(): string {
  return join(stateDir(), "server.json");
}

async function request(port: number, method: string, path: string, body: unknown = null): Promise<{ status: number; body: any }> {
  const payload = body === null ? null : JSON.stringify(body);
  const response = await fetch(`http://${HOST}:${port}${path}`, {
    method,
    headers: payload ? { "content-type": "application/json" } : undefined,
    body: payload ?? undefined,
  });
  const text = await response.text();
  let parsed: any = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

async function health(port: number): Promise<{ app: string; version: string } | null> {
  try {
    const { body } = await request(port, "GET", "/health");
    return body?.app === "pi-design" ? body : null;
  } catch {
    return null;
  }
}

/**
 * Whatever answers on the port. A board left behind by an older package name
 * (or by a previous version) still speaks the same /health and /shutdown, so
 * we can take the port instead of failing with EADDRINUSE.
 */
async function squatter(port: number): Promise<boolean> {
  try {
    const { body } = await request(port, "GET", "/health");
    if (!body || typeof body.app !== "string" || body.app === "pi-design") return false;
    log(`puerto ${port} ocupado por ${body.app}@${body.version}; lo cierro y sigo`);
    await request(port, "POST", "/shutdown").catch(() => {});
    for (let i = 0; i < 30 && (await request(port, "GET", "/health").then(() => true).catch(() => false)); i++) {
      await sleep(100);
    }
    return true;
  } catch {
    return false;
  }
}

async function ensureServer(): Promise<number> {
  const port = serverPort();
  await squatter(port);
  const current = await health(port);
  if (current && current.version === VERSION) return port;
  if (current) {
    await request(port, "POST", "/shutdown").catch(() => {});
    for (let i = 0; i < 20 && (await health(port)); i++) await sleep(100);
  }
  mkdirSync(stateDir(), { recursive: true });
  const logFd = openSync(join(stateDir(), "server.log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "server", "--port", String(port)], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, PI_DESIGN_STATE_DIR: stateDir() },
  });
  child.unref();
  closeSync(logFd);
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    if (await health(port)) return port;
  }
  throw new Error(`server did not start on ${port}; see ${join(stateDir(), "server.log")}`);
}

// --- server -----------------------------------------------------------------

function allowHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const [host, headerPort] = hostHeader.split(":");
  const okHost = host === HOST || host === "localhost";
  const okPort = !headerPort || Number(headerPort) === port;
  return okHost && okPort;
}

function allowOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true; // same-origin fetches and non-browser clients omit it
  return origin === `http://${HOST}:${port}` || origin === `http://localhost:${port}`;
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        fail(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

function sendJson(res: import("node:http").ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res: import("node:http").ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(html);
}

function contentType(file: string): string {
  switch (extname(file).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".woff2":
      return "font/woff2";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function startServer(port: number): void {
  const waiters: Waiter[] = [];

  const flushWaiters = (key: string, feedback: DesignFeedback): void => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].key !== key) continue;
      const waiter = waiters.splice(i, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(feedback);
    }
  };

  const server = createServer(async (req, res) => {
    if (!allowHost(req.headers.host, port) || !allowOrigin(req.headers.origin, port)) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const url = new URL(req.url || "/", `http://${HOST}:${port}`);
    const pathname = url.pathname;
    const key = url.searchParams.get("k") || "";

    try {
      if (req.method === "GET" && pathname === "/health") {
        return sendJson(res, 200, { app: "pi-design", version: VERSION, port });
      }

      if (req.method === "POST" && pathname === "/shutdown") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => process.exit(0), 20);
        return;
      }

      if (req.method === "GET" && pathname === "/api/sessions") {
        return sendJson(res, 200, { sessions: listSessions().map((session) => ({ ...session, variants: session.variants.map((v) => ({ id: v.id, title: v.title })) })) });
      }

      if (req.method === "POST" && pathname === "/api/session") {
        const raw = await readBody(req);
        const body = JSON.parse(raw || "{}") as { variants?: unknown; title?: string; round?: number };
        // Accept both ["/abs/a.html"] and [{ file, title }] so the endpoint is
        // usable from a shell or a test without the CLI.
        const rawVariants = Array.isArray(body.variants) ? body.variants : [];
        const variants = normalizeVariants(
          rawVariants.map((entry: any) => (typeof entry === "string" ? { file: entry } : entry)),
        );
        const id = newSessionId();
        const session: Session = {
          id,
          title: String(body.title || "").trim() || "pi-design",
          round: Number.isInteger(body.round) && Number(body.round) > 0 ? Number(body.round) : 1,
          variants,
          createdAt: new Date().toISOString(),
        };
        writeSession(session);
        return sendJson(res, 201, { id, key: id, url: `http://${HOST}:${port}/b/${id}?k=${id}`, session });
      }

      if (req.method === "GET" && pathname === "/api/await") {
        const session = readSession(key);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        // The human may have sent the round before the agent started waiting.
        if (session.pendingRound) {
          const claimed = session.pendingRound;
          session.pendingRound = null;
          writeSession(session);
          try {
            const stored = JSON.parse(readFileSync(join(stateDir(), "sessions", session.id, roundFile(claimed)), "utf8"));
            return sendJson(res, 200, { status: "feedback", feedback: stored, claimed: true });
          } catch {
            // Round file vanished: fall through and wait for a new one.
          }
        }
        const requested = Number(url.searchParams.get("timeoutMs"));
        const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 30 * 60 * 1000) : DEFAULT_AWAIT_MS;
        const feedback = await new Promise<DesignFeedback | null>((resolveWaiter) => {
          const waiter: Waiter = {
            key,
            resolve: (value) => resolveWaiter(value),
            timer: setTimeout(() => {
              const index = waiters.indexOf(waiter);
              if (index >= 0) waiters.splice(index, 1);
              resolveWaiter(null);
            }, timeoutMs),
          };
          waiters.push(waiter);
        });
        if (!feedback) return sendJson(res, 200, { status: "waiting", session: session.id, round: session.round });
        return sendJson(res, 200, { status: "feedback", feedback });
      }

      if (req.method === "POST" && pathname === "/api/feedback") {
        const session = readSession(key);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        const raw = await readBody(req);
        const feedback = normalizeFeedback(JSON.parse(raw || "{}"), session.variants, session.id, session.round, session.title);
        const dir = join(stateDir(), "sessions", session.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, roundFile(session.round)), `${JSON.stringify(feedback, null, 2)}\n`, "utf8");
        session.round += 1;
        session.pendingRound = feedback.round;
        writeSession(session);
        flushWaiters(session.id, feedback);
        log(`round ${feedback.round} received: ${feedback.marks.length} mark(s)${feedback.winner ? ` · winner ${feedback.winner}` : ""}`);
        return sendJson(res, 200, { ok: true, round: feedback.round, nextRound: session.round, marks: feedback.marks.length, winner: feedback.winner });
      }

      if (req.method === "POST" && pathname === "/api/end") {
        const session = readSession(key);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        session.endedAt = new Date().toISOString();
        writeSession(session);
        return sendJson(res, 200, { ok: true });
      }

      const boardMatch = pathname.match(/^\/b\/([a-f0-9]{12})$/);
      if (req.method === "GET" && boardMatch) {
        const session = readSession(boardMatch[1]);
        if (!session) return sendHtml(res, 404, "<h1>Unknown session</h1>");
        if (key !== session.id) return sendJson(res, 403, { error: "bad key" });
        return sendHtml(
          res,
          200,
          renderBoardHtml({
            title: session.title,
            session: session.id,
            key: session.id,
            round: session.round,
            variants: variantRoutes(session.variants, session.id),
          }),
        );
      }

      const variantMatch = pathname.match(/^\/v\/([A-Z][0-9]?)$/);
      if (req.method === "GET" && variantMatch) {
        const session = readSession(key);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        const variant = session.variants.find((entry) => entry.id === variantMatch[1]);
        if (!variant) return sendJson(res, 404, { error: "unknown variant" });
        let html: string;
        try {
          html = readFileSync(variant.file, "utf8");
        } catch {
          return sendHtml(res, 404, `<h1>Variant missing</h1><p>${variant.file}</p>`);
        }
        return sendHtml(res, 200, injectOverlay(injectBase(html, `/a/${variant.id}/`)));
      }

      // Sibling assets of a variant (its own directory only).
      const assetMatch = pathname.match(/^\/a\/([A-Z][0-9]?)\/(.+)$/);
      if (req.method === "GET" && assetMatch) {
        const session = readSession(key);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        const variant = session.variants.find((entry) => entry.id === assetMatch[1]);
        if (!variant) return sendJson(res, 404, { error: "unknown variant" });
        const base = dirname(variant.file);
        const target = resolve(base, decodeURIComponent(assetMatch[2]));
        if (target !== base && !target.startsWith(base + (platform() === "win32" ? "\\" : "/"))) {
          return sendJson(res, 403, { error: "asset escapes variant directory" });
        }
        try {
          const data = readFileSync(target);
          res.writeHead(200, { "content-type": contentType(target), "cache-control": "no-store", "content-length": data.length });
          return res.end(data);
        } catch {
          return sendJson(res, 404, { error: "asset not found" });
        }
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (error) {
      log(`request failed ${req.method} ${pathname}: ${(error as Error).message}`);
      return sendJson(res, 400, { error: (error as Error).message });
    }
  });

  server.listen(port, HOST, () => {
    log(`server listening on http://${HOST}:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// --- commands ---------------------------------------------------------------

function usage(): string {
  return [
    "pi-design — anotá un diseño en el navegador y devolvé las marcas al agente",
    "",
    "Usage:",
    "  node scripts/pi-design.ts open <file|dir>... [--title <t>] [--round <n>] [--no-open]",
    "  node scripts/pi-design.ts await [--timeout-ms <n>]",
    "  node scripts/pi-design.ts status",
    "  node scripts/pi-design.ts end",
    "  node scripts/pi-design.ts stop",
    "  node scripts/pi-design.ts server [--port <n>]",
    "",
    "Options:",
    "  open: --browser <default|chrome>  default = navegador del sistema; chrome = ventana app",
    "        --no-open                   No abrir nada (imprime la URL)",
    "",
    "Environment: PI_DESIGN_PORT, PI_DESIGN_STATE_DIR,",
    "             PI_DESIGN_NO_BROWSER=1, PI_DESIGN_BROWSER=default|chrome",
  ].join("\n");
}

function valueAfter(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

async function commandOpen(args: string[]): Promise<void> {
  const targets = args.filter((arg, index) => !arg.startsWith("--") && !(index > 0 && args[index - 1].startsWith("--")));
  if (targets.length === 0) throw new Error("open needs at least one file or directory");
  const files = expandTargets(targets);
  const variants = normalizeVariants(files.map((file) => ({ file })));
  const title = valueAfter(args, "--title") || basename(targets[0]).replace(/\.html?$/i, "");
  const roundValue = Number(valueAfter(args, "--round"));
  const round = Number.isInteger(roundValue) && roundValue > 0 ? roundValue : 1;

  const hint = designDirHint(files);
  if (hint) log(hint);

  const port = await ensureServer();
  const previous = currentSession();
  if (previous?.pendingRound) {
    log(
      `ojo: la sesión anterior (${previous.title}) tiene la ronda ${previous.pendingRound} sin cobrar; \`await\` la devuelve igual`,
    );
  }
  if (previous) await request(port, "POST", `/api/end?k=${previous.id}`).catch(() => {});

  const created = await request(port, "POST", "/api/session", { variants, title, round });
  if (created.status !== 201) throw new Error(`could not create session (${created.status} ${JSON.stringify(created.body)})`);
  const { id, url } = created.body as { id: string; url: string };

  const skipBrowser = args.includes("--no-open") || process.env.PI_DESIGN_NO_BROWSER === "1";
  const preference = browserPreference(valueAfter(args, "--browser") ?? process.env.PI_DESIGN_BROWSER);
  const launch = skipBrowser ? { opened: false, how: "skipped" } : openUrl(url, preference);
  if (!launch.opened) log(`no se pudo abrir el navegador (${launch.how}); entrá a ${url}`);

  output({
    session: id,
    url,
    round,
    title,
    variants: variants.map((variant) => ({ id: variant.id, title: variant.title, file: variant.file })),
    browser: launch.how,
    next: `node scripts/pi-design.ts await`,
  });
}

async function commandAwait(args: string[]): Promise<void> {
  const port = await ensureServer();
  const session = pickAwaitSession(listSessions());
  if (!session) throw new Error("no open session; run `open` first");
  const timeoutMs = Number(valueAfter(args, "--timeout-ms"));
  const query = Number.isFinite(timeoutMs) && timeoutMs > 0 ? `?k=${session.id}&timeoutMs=${timeoutMs}` : `?k=${session.id}`;
  log(`esperando marcas en “${session.title}”${session.pendingRound ? " · ronda pendiente" : ""}…`);
  const { body } = await request(port, "GET", `/api/await${query}`);
  if (body.status === "feedback") {
    process.stderr.write(`${summarizeFeedback(body.feedback as DesignFeedback)}\n`);
    output(body.feedback);
    return;
  }
  output({ status: "waiting", session: session.id, round: session.round, hint: "el humano todavía no envió marcas; volvé a llamar a await" });
}

async function commandStatus(): Promise<void> {
  const port = serverPort();
  const alive = await health(port);
  const sessions = listSessions().map((session) => ({
    id: session.id,
    title: session.title,
    round: session.round,
    open: !session.endedAt,
    pendingRound: session.pendingRound ?? null,
    variants: session.variants.map((variant) => `${variant.id}: ${variant.title}`),
  }));
  output({ server: alive ? `http://${HOST}:${port}` : null, stateDir: stateDir(), sessions });
}

async function commandEnd(): Promise<void> {
  const port = await ensureServer();
  const session = currentSession();
  if (!session) throw new Error("no open session");
  await request(port, "POST", `/api/end?k=${session.id}`);
  output({ ok: true, ended: session.id });
}

async function commandStop(): Promise<void> {
  const port = serverPort();
  if (!(await health(port))) return output({ ok: true, stopped: false });
  await request(port, "POST", "/shutdown").catch(() => {});
  output({ ok: true, stopped: true });
}

async function main(): Promise<void> {
  const [, , command = "help", ...args] = process.argv;
  switch (command) {
    case "open":
      return commandOpen(args);
    case "await":
      return commandAwait(args);
    case "status":
      return commandStatus();
    case "end":
      return commandEnd();
    case "stop":
      return commandStop();
    case "server": {
      const port = Number(valueAfter(args, "--port")) || serverPort();
      return startServer(port);
    }
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(`${usage()}\n`);
      return;
    default:
      process.stderr.write(`unknown command: ${command}\n\n${usage()}\n`);
      process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`pi-design: ${(error as Error).message}\n`);
  process.exitCode = 1;
});
