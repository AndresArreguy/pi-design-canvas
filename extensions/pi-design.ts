/**
 * pi-design extension — board tool, `/design` command and the push.
 *
 * The CLI in `scripts/design-canvas.ts` stays the single implementation; this
 * extension only (a) exposes it as a tool the model can pick by intent and
 * (b) watches the state directory so a new round wakes the agent with a user
 * message instead of waiting for someone to call `await`.
 *
 * Nothing here writes into the project: variants live in the repo's
 * `.design/` (gitignored), state lives under `~/.pi/agent/design-canvas`.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

import {
  announcedKey,
  newPendingRounds,
  notificationText,
  parseAnnounced,
  trimAnnounced,
  type SessionLike,
} from "../lib/notify.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "scripts", "design-canvas.ts");
const WATCH_MS = 2500;
const CLI_TIMEOUT_MS = 150_000;

interface PiLike {
  on?(event: string, handler: (event: any, ctx: any) => any): void;
  registerTool?(definition: any): void;
  registerCommand?(name: string, options: any): void;
  sendUserMessage?(content: string, options?: any): Promise<void> | void;
  getAllTools?(): any[];
  log?(message: string): void;
}

interface ActiveWatch {
  timer: NodeJS.Timeout;
  announced: string[];
}

function stateDir(): string {
  return process.env.PI_DESIGN_STATE_DIR?.trim() || path.join(process.env.HOME || process.env.USERPROFILE || "", ".pi", "agent", "pi-design");
}

function sessionsDir(): string {
  return path.join(stateDir(), "sessions");
}

function announcedFile(): string {
  return path.join(stateDir(), "notified.json");
}

function readSessions(): SessionLike[] {
  let names: string[];
  try {
    names = fs.readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const sessions: SessionLike[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const session = JSON.parse(fs.readFileSync(path.join(sessionsDir(), name), "utf8")) as SessionLike;
      if (session && typeof session.id === "string") sessions.push(session);
    } catch {
      /* a half-written session file is skipped, not fatal */
    }
  }
  return sessions;
}

function readAnnounced(): string[] {
  try {
    return parseAnnounced(fs.readFileSync(announcedFile(), "utf8"));
  } catch {
    return [];
  }
}

function writeAnnounced(keys: string[]): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(announcedFile(), `${JSON.stringify(trimAnnounced(keys), null, 2)}\n`, "utf8");
  } catch {
    /* best effort: a missing file only means a duplicate notification */
  }
}

function marksInRound(session: string, round: number): { marks: number; winner: string | null } {
  try {
    const file = path.join(sessionsDir(), session, `round-${String(round).padStart(2, "0")}.json`);
    const payload = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      marks: Array.isArray(payload.marks) ? payload.marks.length : 0,
      winner: typeof payload.winner === "string" ? payload.winner : null,
    };
  } catch {
    return { marks: 0, winner: null };
  }
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, PI_DESIGN_STATE_DIR: stateDir() },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function parseJson(text: string): any {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    if (start < 0) return null;
    try {
      return JSON.parse(trimmed.slice(start));
    } catch {
      return null;
    }
  }
}

function formatPayload(payload: any): string {
  if (!payload) return "(sin salida del canvas)";
  if (payload.status === "waiting") {
    return `Sin marcas todavía en la ronda ${payload.round}. El humano sigue anotando: volvé a llamar action=await.`;
  }
  const lines: string[] = [];
  lines.push(`Ronda ${payload.round} · ${payload.title} · ${payload.marks?.length ?? 0} marca(s)`);
  if (payload.winner) lines.push(`Ganadora: ${payload.winner}`);
  for (const mark of payload.marks ?? []) {
    lines.push(`- #${mark.id} [${mark.variant}] ${String(mark.sentiment).toUpperCase()} · ${mark.selector}`);
    if (mark.snippet) lines.push(`  dice: «${mark.snippet}»`);
    if (mark.comment) lines.push(`  pide: ${mark.comment}`);
  }
  return lines.join("\n");
}

export default function piDesignExtension(pi: PiLike): void {
  let watch: ActiveWatch | null = null;

  const notify = async (ctx: any, text: string) => {
    try {
      if (typeof ctx?.sendUserMessage === "function") return await ctx.sendUserMessage(text);
      if (typeof pi.sendUserMessage === "function") return await pi.sendUserMessage(text);
      pi.log?.(text);
      return undefined;
    } catch {
      return undefined;
    }
  };

  const tick = async (ctx: any) => {
    if (!watch) return;
    const sessions = readSessions();
    const fresh = newPendingRounds(sessions, watch.announced);
    if (fresh.length === 0) {
      const pending = sessions.some((session) => session.pendingRound);
      ctx?.ui?.setStatus?.("design", pending ? "design: ronda sin cobrar" : "design: esperando marcas");
      return;
    }
    for (const entry of fresh) {
      watch.announced.push(announcedKey(entry.session, entry.round));
      const { marks, winner } = marksInRound(entry.session, entry.round);
      await notify(ctx, notificationText(entry, marks, winner));
    }
    writeAnnounced(watch.announced);
    ctx?.ui?.setStatus?.("design", "design: ronda lista");
  };

  const startWatch = (ctx: any) => {
    if (watch) return;
    watch = { timer: setInterval(() => void tick(ctx), WATCH_MS), announced: readAnnounced() };
    watch.timer.unref?.();
  };

  const stopWatch = () => {
    if (!watch) return;
    clearInterval(watch.timer);
    watch = null;
  };

  pi.on?.("session_start", async (_event, ctx) => {
    startWatch(ctx);
    const sessions = readSessions();
    if (sessions.some((session) => session.pendingRound)) await tick(ctx);
  });

  pi.on?.("session_shutdown", async (_event, ctx) => {
    ctx?.ui?.setStatus?.("design", undefined);
    stopWatch();
  });

  pi.registerTool?.({
    name: "design_board",
    label: "pi-design",
    description:
      "Iterate a visual design with the human in a browser board: open 1–4 HTML variants, let them mark elements (like/dislike/question + comment) and pick a winner, and get that feedback back as JSON. Use it for landing pages, dashboards and any UI whose verdict is visual rather than textual.",
    promptSnippet: "Open a design board, wait for the human's marks, and get them as JSON",
    promptGuidelines: [
      "Write the variant HTML under the project's .design/<round>/ (gitignored) and pass that directory to action=open.",
      "Call action=await after telling the human the board is open: it blocks until they press Enviar, so do not call it speculatively.",
      "When a round arrives, apply the marks literally, then open the next round with action=open instead of editing the same files in place.",
      "A round may arrive as a user message even while you are working; the payload still comes from action=await.",
    ],
    parameters: Type.Object({
      action: Type.String({ description: "open | await | status | close" }),
      files: Type.Optional(Type.Array(Type.String(), { description: "HTML files or directories for action=open" })),
      title: Type.Optional(Type.String({ description: "Board title (action=open)" })),
      round: Type.Optional(Type.Number({ description: "Round number (action=open), default 1" })),
      browser: Type.Optional(Type.String({ description: "default | chrome (action=open)" })),
      noOpen: Type.Optional(Type.Boolean({ description: "Do not launch a browser (action=open)" })),
      timeoutMs: Type.Optional(Type.Number({ description: "How long action=await blocks, default 120000" })),
    }),
    async execute(_toolCallId: string, params: any, signal?: AbortSignal, _onUpdate?: any, ctx?: any) {
      const action = String(params?.action || "").trim();
      if (action === "open") {
        const files: string[] = Array.isArray(params?.files) ? params.files : [];
        if (files.length === 0) {
          return { content: [{ type: "text", text: "design_board: action=open needs at least one file or directory in `files`." }], isError: true };
        }
        const args = ["open", ...files];
        if (params?.title) args.push("--title", String(params.title));
        if (Number.isFinite(Number(params?.round))) args.push("--round", String(params.round));
        if (params?.browser) args.push("--browser", String(params.browser));
        if (params?.noOpen) args.push("--no-open");
        const result = await runCli(args);
        const payload = parseJson(result.stdout);
        if (!payload?.url) {
          return {
            content: [{ type: "text", text: `design_board: no se pudo abrir el board.\n${result.stderr || result.stdout}` }],
            isError: true,
          };
        }
        startWatch(ctx);
        return {
          content: [
            {
              type: "text",
              text: [
                `Board abierto (sesión ${payload.session}, ronda ${payload.round}).`,
                `URL: ${payload.url}`,
                `Abrió en: ${payload.browser}`,
                "Variantes: " + (payload.variants ?? []).map((variant: any) => `${variant.id} ${variant.title}`).join(" · "),
                "Ahora llamá design_board action=await para esperar las marcas.",
              ].join("\n"),
            },
          ],
          details: payload,
        };
      }

      if (action === "await") {
        const timeoutMs = Number(params?.timeoutMs) > 0 ? Number(params.timeoutMs) : 120_000;
        const result = await runCli(["await", "--timeout-ms", String(timeoutMs)], Math.min(timeoutMs + 30_000, CLI_TIMEOUT_MS));
        const payload = parseJson(result.stdout);
        if (!payload) {
          return { content: [{ type: "text", text: `design_board: sin respuesta del canvas.\n${result.stderr}` }], isError: true };
        }
        if (payload.status === "waiting") {
          return { content: [{ type: "text", text: formatPayload(payload) }], details: payload };
        }
        if (watch) {
          watch.announced.push(announcedKey(payload.session, payload.round));
          writeAnnounced(watch.announced);
        }
        return { content: [{ type: "text", text: formatPayload(payload) }], details: payload };
      }

      if (action === "status") {
        const result = await runCli(["status"], 20_000);
        const payload = parseJson(result.stdout);
        return { content: [{ type: "text", text: payload ? JSON.stringify(payload, null, 2) : result.stderr || "(sin sesiones)" }], details: payload };
      }

      if (action === "close") {
        const result = await runCli(["stop"], 20_000);
        stopWatch();
        return { content: [{ type: "text", text: result.stdout.trim() || "canvas detenido" }] };
      }

      return {
        content: [
          { type: "text", text: "design_board: action debe ser uno de open | await | status | close." },
        ],
        isError: true,
      };
    },
  });

  pi.registerCommand?.("design", {
    description: "pi-design: /design open <dir> | await | status | stop",
    async handler(args: string, ctx: any) {
      const [sub = "status", ...rest] = String(args || "").trim().split(/\s+/).filter(Boolean);
      const map: Record<string, string[]> = {
        open: ["open", ...rest],
        await: ["await", ...rest],
        status: ["status"],
        stop: ["stop"],
        close: ["stop"],
      };
      const cliArgs = map[sub];
      if (!cliArgs) {
        await notify(ctx, "Uso: /design open <dir> | await | status | stop");
        return { handled: true };
      }
      const result = await runCli(cliArgs, sub === "await" ? CLI_TIMEOUT_MS : 30_000);
      await notify(ctx, [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n\n") || "sin salida");
      return { handled: true };
    },
  });
}
