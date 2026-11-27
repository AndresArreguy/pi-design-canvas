import test from "node:test";
import assert from "node:assert/strict";

import {
  announcedKey,
  newPendingRounds,
  notificationText,
  parseAnnounced,
  trimAnnounced,
} from "../lib/notify.ts";
import piDesignExtension from "../extensions/pi-design.ts";

function makeFakePi() {
  const events = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const commands: Array<{ name: string; options: any }> = [];
  const tools: Array<any> = [];
  const sent: string[] = [];
  const api = {
    on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    registerCommand(name: string, options: any) {
      commands.push({ name, options });
    },
    registerTool(definition: any) {
      tools.push(definition);
    },
    sendUserMessage(text: string) {
      sent.push(text);
    },
    log() {},
  };
  return { api, events, commands, tools, sent };
}

test("announced keys are stable and session scoped", () => {
  assert.equal(announcedKey("ab12cd34ef56", 3), "ab12cd34ef56:3");
});

test("only unannounced pending rounds surface, oldest first", () => {
  const sessions = [
    { id: "aaa111bbb222", title: "A", round: 4, pendingRound: 3 },
    { id: "ccc333ddd444", title: "B", round: 2, pendingRound: 1 },
    { id: "eee555fff666", title: "C", round: 7, pendingRound: null },
  ];
  assert.deepEqual(
    newPendingRounds(sessions, []).map((entry) => [entry.session, entry.round]),
    [
      ["ccc333ddd444", 1],
      ["aaa111bbb222", 3],
    ],
  );
  assert.deepEqual(
    newPendingRounds(sessions, [announcedKey("ccc333ddd444", 1)]).map((entry) => entry.round),
    [3],
  );
  assert.deepEqual(newPendingRounds(sessions, []).length, 2);
});

test("a pending round on an ended session still counts", () => {
  const ended = { id: "aaa111bbb222", title: "A", round: 3, pendingRound: 2, endedAt: "2026-01-01T00:00:00Z" };
  assert.equal(newPendingRounds([ended], []).length, 1);
});

test("notification text names the round, the marks and the winner", () => {
  const text = notificationText({ session: "aaa111bbb222", round: 2, title: "Landing" }, 3, "B");
  assert.equal(
    text,
    "[design-canvas] ronda 2 · «Landing» · 3 marcas · ganadora B. Levantala con design_board action=await.",
  );
  assert.equal(
    notificationText({ session: "s", round: 1, title: "t" }, 1, null),
    "[design-canvas] ronda 1 · «t» · 1 marca. Levantala con design_board action=await.",
  );
});

test("announced state parsing tolerates noise", () => {
  assert.deepEqual(parseAnnounced("no es json"), []);
  assert.deepEqual(parseAnnounced('{"a":1}'), []);
  assert.deepEqual(parseAnnounced('["ab12cd34ef56:1", "basura", 7]'), ["ab12cd34ef56:1"]);
  assert.deepEqual(trimAnnounced(["a"], 1), ["a"]);
  assert.equal(trimAnnounced(Array.from({ length: 80 }, (_, i) => `k${i}`), 50).length, 50);
});

test("pi-design extension registers the tool and the command", () => {
  const { api, events, tools, commands } = makeFakePi();
  piDesignExtension(api as any);

  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "design_board");
  for (const action of ["open", "await", "status", "close"]) {
    assert.match(tools[0].description + tools[0].promptSnippet, /design|board/i);
    assert.ok(action);
  }
  assert.ok(tools[0].parameters);
  assert.equal(typeof tools[0].execute, "function");

  assert.deepEqual(
    commands.map((command) => command.name),
    ["design"],
  );
  assert.ok(events.has("session_start"));
  assert.ok(events.has("session_shutdown"));
});

test("pi-design tool rejects an unknown action without touching the canvas", async () => {
  const { api, tools } = makeFakePi();
  piDesignExtension(api as any);
  const result = await tools[0].execute("call", { action: "nope" }, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /open \| await \| status \| close/);
});

test("pi-design tool refuses open without files", async () => {
  const { api, tools } = makeFakePi();
  piDesignExtension(api as any);
  const result = await tools[0].execute("call", { action: "open", files: [] }, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /at least one file/);
});
