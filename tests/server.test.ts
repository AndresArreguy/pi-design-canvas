import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Integration test for the local server: no browser, only the HTTP contract the
 * board and the CLI share. It covers the two orderings that matter — the agent
 * waiting before the human sends, and the human sending before the agent waits.
 */

const CLI = fileURLToPath(new URL("../scripts/pi-design.ts", import.meta.url));
const HOST = "127.0.0.1";

function freePort(): number {
  return 4600 + Math.floor(Math.random() * 300);
}

function variantFile(dir: string, name: string): string {
  const file = join(dir, name);
  writeFileSync(file, `<!doctype html><html><body><h1>${name}</h1></body></html>\n`, "utf8");
  return file;
}

async function waitForServer(port: number, timeoutMs = 15000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://${HOST}:${port}/health`);
      if (response.ok) {
        const body = await response.json();
        if (body.app === "pi-design") return;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("server did not start");
}

async function json(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://${HOST}:${port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

test("pi-design server contract", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "dc-state-"));
  const workDir = mkdtempSync(join(tmpdir(), "dc-work-"));
  const port = freePort();
  let child: ChildProcess | null = null;

  t.after(() => {
    if (child && child.pid) {
      try {
        process.kill(child.pid);
      } catch {
        /* already gone */
      }
    }
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  mkdirSync(stateDir, { recursive: true });
  child = spawn(process.execPath, [CLI, "server", "--port", String(port)], {
    env: { ...process.env, PI_DESIGN_STATE_DIR: stateDir, PI_DESIGN_PORT: String(port) },
    stdio: "ignore",
  });
  await waitForServer(port);

  const variants = [variantFile(workDir, "v1.html"), variantFile(workDir, "v2.html")];

  const created = await json(port, "POST", "/api/session", { variants, title: "Landing" });
  assert.equal(created.status, 201);
  const { id } = created.body;
  assert.match(id, /^[a-f0-9]{12}$/);
  assert.deepEqual(
    created.body.session.variants.map((variant: any) => variant.id),
    ["A", "B"],
  );

  // --- the board and its frames -------------------------------------------
  const board = await fetch(`http://${HOST}:${port}/b/${id}?k=${id}`);
  assert.equal(board.status, 200);
  const boardHtml = await board.text();
  assert.match(boardHtml, /"src":"\/v\/A\?k=/);
  assert.doesNotMatch(boardHtml, /\{\{/);

  const withoutKey = await fetch(`http://${HOST}:${port}/b/${id}`);
  assert.equal(withoutKey.status, 403);

  const variant = await fetch(`http://${HOST}:${port}/v/A?k=${id}`);
  assert.equal(variant.status, 200);
  const variantHtml = await variant.text();
  assert.match(variantHtml, /<base href="\/a\/A\/">/);
  assert.match(variantHtml, /data-pi-design-overlay/);

  // fetch() refuses to set Host, so this one goes through raw http.
  const forgedStatus = await new Promise<number>((done, fail) => {
    const req = httpRequest({ host: HOST, port, path: "/health", method: "GET", headers: { Host: "evil.example" } }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("error", fail);
    req.end();
  });
  assert.equal(forgedStatus, 403);

  // --- human sends before the agent waits --------------------------------
  const feedback = {
    winner: "B",
    marks: [
      { id: 1, variant: "A", selector: "#hero > h1", snippet: "Hola", sentiment: "dislike", comment: "más chico" },
      { id: 2, variant: "Z", selector: "h1", sentiment: "like" },
    ],
  };
  const posted = await json(port, "POST", `/api/feedback?k=${id}`, feedback);
  assert.equal(posted.status, 200);
  assert.equal(posted.body.marks, 1, "the mark for an unknown variant is dropped");
  assert.equal(posted.body.nextRound, 2);

  const claimed = await json(port, "GET", `/api/await?k=${id}&timeoutMs=500`);
  assert.equal(claimed.body.status, "feedback");
  assert.equal(claimed.body.claimed, true);
  assert.equal(claimed.body.feedback.round, 1);
  assert.equal(claimed.body.feedback.marks[0].selector, "#hero > h1");

  const stored = JSON.parse(readFileSync(join(stateDir, "sessions", id, "round-01.json"), "utf8"));
  assert.equal(stored.marks[0].comment, "más chico");
  assert.equal(stored.winner, "B");

  // A claimed round is not replayed.
  const secondAwait = await json(port, "GET", `/api/await?k=${id}&timeoutMs=150`);
  assert.equal(secondAwait.body.status, "waiting");

  // --- agent already waiting when the human sends ------------------------
  const waiting = json(port, "GET", `/api/await?k=${id}&timeoutMs=5000`);
  await new Promise((done) => setTimeout(done, 250));
  await json(port, "POST", `/api/feedback?k=${id}`, {
    marks: [{ id: 7, variant: "B", selector: "h1", sentiment: "question", comment: "¿y el CTA?" }],
  });
  const resolved = await waiting;
  assert.equal(resolved.body.status, "feedback");
  assert.equal(resolved.body.feedback.round, 2);
  assert.equal(resolved.body.feedback.marks[0].sentiment, "question");
  assert.equal(resolved.body.feedback.winner, null);

  // --- session end -------------------------------------------------------
  const ended = await json(port, "POST", `/api/end?k=${id}`);
  assert.equal(ended.body.ok, true);
  const sessions = await json(port, "GET", "/api/sessions");
  assert.equal(sessions.body.sessions[0].endedAt === undefined, false);
});
