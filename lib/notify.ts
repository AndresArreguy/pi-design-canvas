/**
 * pi-design — notification logic (pure).
 *
 * The extension polls the canvas state directory and, when a round the agent
 * has not been told about appears, pushes a user message. Everything that can
 * be decided from data alone lives here so it can be unit tested without
 * timers, files or a running server; `extensions/pi-design.ts` only wires it
 * to the filesystem and to `pi.sendUserMessage`.
 */

export interface SessionLike {
  id: string;
  title: string;
  round: number;
  pendingRound?: number | null;
  endedAt?: string;
}

export interface PendingRound {
  session: string;
  round: number;
  title: string;
}

/** Stable key so a restart does not announce the same round twice. */
export function announcedKey(session: string, round: number): string {
  return `${session}:${round}`;
}

/**
 * Rounds waiting for the agent that were not announced yet. A pending round on
 * an ended session still counts: opening a new board must not lose feedback.
 */
export function newPendingRounds(sessions: SessionLike[], announced: string[]): PendingRound[] {
  const seen = new Set(announced);
  return sessions
    .filter((session) => Boolean(session.pendingRound))
    .map((session) => ({
      session: session.id,
      round: Number(session.pendingRound),
      title: session.title,
    }))
    .filter((entry) => Number.isInteger(entry.round) && entry.round > 0)
    .filter((entry) => !seen.has(announcedKey(entry.session, entry.round)))
    .sort((a, b) => a.round - b.round);
}

/** What the agent sees when a round lands. Short: the payload comes from `await`. */
export function notificationText(entry: PendingRound, marks: number, winner: string | null): string {
  const parts = [`ronda ${entry.round}`, `«${entry.title}»`, `${marks} marca${marks === 1 ? "" : "s"}`];
  if (winner) parts.push(`ganadora ${winner}`);
  return `[design-canvas] ${parts.join(" · ")}. Levantala con design_board action=await.`;
}

/** Parses the `announced` state file, tolerating anything malformed. */
export function parseAnnounced(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && /^[a-f0-9]{12}:\d+$/.test(value));
  } catch {
    return [];
  }
}

/** Keeps the state file small: only the newest N keys matter. */
export function trimAnnounced(keys: string[], max = 50): string[] {
  return keys.slice(-max);
}
