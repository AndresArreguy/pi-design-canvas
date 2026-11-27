/**
 * pi-design — pure core.
 *
 * Everything here is deterministic and side-effect free so it can be unit
 * tested in Node and, where noted, serialised into the browser (the overlay
 * injects `selectorFor` with `Function.prototype.toString`). Filesystem,
 * process and HTTP concerns live in `scripts/design-canvas.ts`.
 */

export const SENTIMENTS = ["like", "dislike", "question", "note"] as const;
export type Sentiment = (typeof SENTIMENTS)[number];

export const MAX_MARKS = 200;
export const MAX_COMMENT = 2000;
export const MAX_SELECTOR = 400;
export const MAX_SNIPPET = 300;

export interface VariantInput {
  /** Path on disk, as given by the caller. */
  file: string;
  /** Optional human title; defaults to the file's basename. */
  title?: string;
}

export interface Variant {
  /** Stable letter used by the board, the vote and every mark. */
  id: string;
  /** Absolute path of the HTML file. */
  file: string;
  title: string;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DesignMark {
  id: number;
  variant: string;
  selector: string;
  snippet: string;
  sentiment: Sentiment;
  comment: string;
  rect: Rect;
}

export interface DesignFeedback {
  session: string;
  round: number;
  title: string;
  /** Winning variant id, or null when the human did not pick one. */
  winner: string | null;
  variants: Variant[];
  marks: DesignMark[];
  sentAt: string;
}

/** A → B → … → Z → A2 → B2 … so a board never runs out of labels. */
export function variantLetters(count: number): string[] {
  const letters: string[] = [];
  for (let i = 0; i < count; i++) {
    const letter = String.fromCharCode(65 + (i % 26));
    letters.push(i < 26 ? letter : `${letter}${Math.floor(i / 26) + 1}`);
  }
  return letters;
}

/**
 * Assigns board letters and titles to the files the caller asked for.
 * Paths must already be absolute; the CLI resolves them and checks existence.
 */
export function normalizeVariants(inputs: VariantInput[]): Variant[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error("pi-design: at least one variant is required");
  }
  if (inputs.length > 26) {
    throw new Error("pi-design: 26 variants is the maximum");
  }
  const ids = variantLetters(inputs.length);
  const seen = new Set<string>();
  return inputs.map((input, index) => {
    const file = String(input?.file ?? "").trim();
    if (!file) throw new Error(`pi-design: variant ${ids[index]} has no file`);
    if (seen.has(file)) throw new Error(`pi-design: duplicate variant file ${file}`);
    seen.add(file);
    const title = String(input?.title ?? "").trim() || baseName(file);
    return { id: ids[index], file, title };
  });
}

function baseName(file: string): string {
  const parts = file.split(/[\\/]/);
  return parts[parts.length - 1] || file;
}

function clampText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  const normalized = text.replace(/\r\n/g, "\n").trim();
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

/** Same as clampText but flattened to one line: snippets are previews. */
function clampLine(value: unknown, max: number): string {
  return clampText(clampText(value, max).replace(/\s+/g, " "), max);
}

function toSentiment(value: unknown): Sentiment {
  return (SENTIMENTS as readonly string[]).includes(String(value))
    ? (String(value) as Sentiment)
    : "note";
}

function toRect(value: unknown): Rect {
  const source = (value ?? {}) as Record<string, unknown>;
  const number = (key: string): number => {
    const raw = Number(source[key]);
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : 0;
  };
  return { x: number("x"), y: number("y"), w: number("w"), h: number("h") };
}

/**
 * Validates and normalises the payload the board posts. Throws on shapes we
 * cannot reason about (wrong session, marks pointing at unknown variants) and
 * silently drops marks that are only malformed in cosmetic ways.
 */
export function normalizeFeedback(raw: unknown, variants: Variant[], session: string, round: number, title: string, now = new Date()): DesignFeedback {
  if (!raw || typeof raw !== "object") throw new Error("pi-design: feedback body must be an object");
  const body = raw as Record<string, unknown>;
  const known = new Set(variants.map((variant) => variant.id));

  const winnerRaw = body.winner == null ? null : String(body.winner).trim().toUpperCase();
  const winner = winnerRaw && known.has(winnerRaw) ? winnerRaw : null;

  const seenIds = new Set<number>();
  const marks: DesignMark[] = [];
  const rawMarks = Array.isArray(body.marks) ? body.marks : [];
  for (const entry of rawMarks) {
    if (marks.length >= MAX_MARKS) break;
    if (!entry || typeof entry !== "object") continue;
    const mark = entry as Record<string, unknown>;
    const variant = String(mark.variant ?? "").trim().toUpperCase();
    if (!known.has(variant)) continue;
    const selector = clampText(mark.selector, MAX_SELECTOR);
    if (!selector) continue;
    const id = Number(mark.id);
    const safeId = Number.isInteger(id) && id > 0 ? id : marks.length + 1;
    if (seenIds.has(safeId)) continue;
    seenIds.add(safeId);
    marks.push({
      id: safeId,
      variant,
      selector,
      snippet: clampLine(mark.snippet, MAX_SNIPPET),
      sentiment: toSentiment(mark.sentiment),
      comment: clampText(mark.comment, MAX_COMMENT),
      rect: toRect(mark.rect),
    });
  }
  marks.sort((a, b) => a.id - b.id);

  return {
    session,
    round,
    title,
    winner,
    variants,
    marks,
    sentAt: now.toISOString(),
  };
}

/**
 * Where a mark's selector came from, written for a model to act on: variant,
 * element path, what the element said, and what the human wants.
 */
export function summarizeFeedback(feedback: DesignFeedback): string {
  const lines: string[] = [];
  const variantById = new Map(feedback.variants.map((variant) => [variant.id, variant]));
  lines.push(
    `Ronda ${feedback.round} · ${feedback.title} · ${feedback.marks.length} marca${feedback.marks.length === 1 ? "" : "s"}`,
  );
  if (feedback.winner) {
    const winner = variantById.get(feedback.winner);
    lines.push(`Ganadora: ${feedback.winner}${winner ? ` (${winner.title})` : ""}`);
  } else if (feedback.variants.length > 1) {
    lines.push("Ganadora: sin elegir");
  }
  for (const mark of feedback.marks) {
    const variant = variantById.get(mark.variant);
    const head = `${mark.id}. [${mark.variant}] ${mark.sentiment.toUpperCase()} · ${mark.selector}`;
    lines.push(head);
    if (mark.snippet) lines.push(`   dice: «${mark.snippet}»`);
    if (mark.comment) lines.push(`   pide: ${mark.comment}`);
    if (variant && variant.file) lines.push(`   archivo: ${variant.file}`);
  }
  return lines.join("\n");
}

/**
 * Runs in the browser (injected as source) and in Node (unit tests) — keep it
 * free of DOM-only globals so both work. Builds a selector that survives being
 * read back by a human or a model: ids first, then a structural path of
 * `tag.class:nth-of-type(n)` segments.
 */
export function selectorFor(el: any): string {
  if (!el || !el.tagName) return "";
  const parts: string[] = [];
  let node = el;
  let depth = 0;
  while (node && node.tagName && node.tagName !== "BODY" && depth < 8) {
    const id = typeof node.getAttribute === "function" ? node.getAttribute("id") : null;
    if (id) {
      parts.unshift(`#${id}`);
      break;
    }
    const tag = String(node.tagName).toLowerCase();
    const className =
      typeof node.getAttribute === "function" ? String(node.getAttribute("class") || "").trim() : "";
    const first = className.split(/\s+/).filter(Boolean)[0];
    let segment = first ? `${tag}.${first}` : tag;
    const parent = node.parentElement;
    if (parent && parent.children) {
      const siblings = Array.from(parent.children as ArrayLike<any>);
      const sameTag = siblings.filter((child: any) => child.tagName === node.tagName);
      if (sameTag.length > 1) {
        segment += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
    }
    parts.unshift(segment);
    node = parent;
    depth += 1;
  }
  return parts.join(" > ");
}

/** Short, single-line preview of the element's text, for the mark card. */
export function snippetFor(el: any, max = 120): string {
  const text = typeof el?.textContent === "string" ? el.textContent : "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Round files live outside the project: one JSON per round. */
export function roundFile(round: number): string {
  const safe = Number.isInteger(round) && round > 0 ? round : 1;
  return `round-${String(safe).padStart(2, "0")}.json`;
}

/**
 * Default-browser resolution on Windows, as pure parsing so it can be tested:
 * `reg query` prints the ProgId of the http handler, and that ProgId's
 * `shell\open\command` is a command line with a `%1` placeholder.
 */
export function parseRegProgId(output: string): string | null {
  const match = String(output).match(/ProgId\s+REG_SZ\s+(\S+)/i);
  return match ? match[1] : null;
}

export function parseRegCommand(output: string): string | null {
  const match = String(output).match(/REG_SZ\s+(.+?)\s*$/m);
  return match ? match[1].trim() : null;
}

export function parseWindowsBrowserCommand(commandLine: string, url: string): { exe: string; args: string[] } | null {
  const line = String(commandLine || "").trim();
  if (!line) return null;
  let exe: string;
  let rest: string;
  if (line.startsWith('"')) {
    const close = line.indexOf('"', 1);
    if (close < 0) return null;
    exe = line.slice(1, close);
    rest = line.slice(close + 1).trim();
  } else {
    const exeEnd = line.toLowerCase().indexOf(".exe");
    if (exeEnd < 0) return null;
    exe = line.slice(0, exeEnd + 4);
    rest = line.slice(exeEnd + 4).trim();
  }
  if (!exe) return null;
  // Split on spaces but keep quoted arguments together.
  const args: string[] = [];
  const pattern = /"([^"]*)"|(\S+)/g;
  let token: RegExpExecArray | null;
  while ((token = pattern.exec(rest))) args.push(token[1] !== undefined ? token[1] : token[2]);
  const withUrl = args.map((arg) => arg.replace(/%1|%L|%l/gi, url));
  if (!/%(1|l)/i.test(rest)) withUrl.push(url);
  return { exe, args: withUrl };
}

/** How `open` should launch the board: the system browser or a Chrome app window. */
export type BrowserPreference = "default" | "chrome";

export function browserPreference(value: unknown): BrowserPreference {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return "default";
  if (raw === "chrome" || raw === "app" || raw === "chromium") return "chrome";
  return "default";
}

/**
 * Which session `await` should claim: an unclaimed round wins even if the
 * session was already ended (opening a new board must not orphan feedback),
 * otherwise the newest session still open.
 */
export function pickAwaitSession<T extends { createdAt: string; endedAt?: string; pendingRound?: number | null }>(
  sessions: T[],
): T | null {
  const pending = sessions.filter((session) => Boolean(session.pendingRound));
  if (pending.length > 0) {
    return [...pending].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];
  }
  const open = sessions.filter((session) => !session.endedAt);
  return open.length > 0 ? [...open].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] : null;
}

/** Session ids double as capability tokens: 12 lowercase hex chars. */
export function isSessionId(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{12}$/.test(value);
}
