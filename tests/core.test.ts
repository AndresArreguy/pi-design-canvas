import test from "node:test";
import assert from "node:assert/strict";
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
  selectorFor,
  snippetFor,
  summarizeFeedback,
  variantLetters,
  MAX_MARKS,
} from "../lib/core.ts";

function variant(id: string, title = `${id}.html`) {
  return { id, file: `/tmp/${title}`, title };
}

test("labels a board A, B, C … and keeps going past Z", () => {
  assert.deepEqual(variantLetters(3), ["A", "B", "C"]);
  assert.equal(variantLetters(27)[25], "Z");
  assert.equal(variantLetters(27)[26], "A2");
});

test("normalizes variants with board letters and file basenames", () => {
  const variants = normalizeVariants([
    { file: "/tmp/landing-v1.html" },
    { file: "/tmp/landing-v2.html", title: "Opción B" },
  ]);
  assert.deepEqual(
    variants.map((v) => [v.id, v.title]),
    [
      ["A", "landing-v1.html"],
      ["B", "Opción B"],
    ],
  );
});

test("rejects empty, duplicated and oversized variant sets", () => {
  assert.throws(() => normalizeVariants([]), /at least one variant/);
  assert.throws(() => normalizeVariants([{ file: "/tmp/a.html" }, { file: "/tmp/a.html" }]), /duplicate/);
  assert.throws(() => normalizeVariants([{ file: "   " }]), /has no file/);
  const many = Array.from({ length: 27 }, (_, i) => ({ file: `/tmp/v${i}.html` }));
  assert.throws(() => normalizeVariants(many), /26 variants/);
});

test("keeps a valid winner vote and drops an unknown one", () => {
  const variants = [variant("A"), variant("B")];
  const withWinner = normalizeFeedback({ winner: "b", marks: [] }, variants, "ab12cd34ef56", 1, "Landing");
  assert.equal(withWinner.winner, "B");

  const bogus = normalizeFeedback({ winner: "Z", marks: [] }, variants, "ab12cd34ef56", 1, "Landing");
  assert.equal(bogus.winner, null);
});

test("drops marks for unknown variants and marks without selector", () => {
  const variants = [variant("A")];
  const feedback = normalizeFeedback(
    {
      marks: [
        { id: 1, variant: "A", selector: "h1", sentiment: "like" },
        { id: 2, variant: "B", selector: "h1" },
        { id: 3, variant: "A", selector: "   " },
        { id: 4, variant: "A" },
      ],
    },
    variants,
    "ab12cd34ef56",
    2,
    "Landing",
  );
  assert.deepEqual(
    feedback.marks.map((m) => m.id),
    [1],
  );
});

test("normalizes sentiment, clamps text and orders marks by id", () => {
  const variants = [variant("A")];
  const feedback = normalizeFeedback(
    {
      marks: [
        { id: 9, variant: "A", selector: "p", sentiment: "obviously-bad", comment: "x".repeat(4000) },
        { id: 2, variant: "A", selector: "h1", sentiment: "dislike", snippet: "Hola\n  mundo  " },
      ],
    },
    variants,
    "ab12cd34ef56",
    1,
    "Landing",
    new Date("2026-01-02T03:04:05Z"),
  );
  assert.deepEqual(
    feedback.marks.map((m) => m.id),
    [2, 9],
  );
  assert.equal(feedback.marks[0].sentiment, "dislike");
  assert.equal(feedback.marks[0].snippet, "Hola mundo");
  assert.equal(feedback.marks[1].sentiment, "note");
  assert.ok(feedback.marks[1].comment.length <= 2000);
  assert.equal(feedback.sentAt, "2026-01-02T03:04:05.000Z");
});

test("caps the number of marks a board can send", () => {
  const variants = [variant("A")];
  const marks = Array.from({ length: MAX_MARKS + 25 }, (_, i) => ({
    id: i + 1,
    variant: "A",
    selector: "p",
  }));
  const feedback = normalizeFeedback({ marks }, variants, "ab12cd34ef56", 1, "Landing");
  assert.equal(feedback.marks.length, MAX_MARKS);
});

test("rejects a feedback body that is not an object", () => {
  assert.throws(() => normalizeFeedback(null, [variant("A")], "ab12cd34ef56", 1, "x"), /must be an object/);
  assert.throws(() => normalizeFeedback("nope", [variant("A")], "ab12cd34ef56", 1, "x"), /must be an object/);
});

test("summarizes feedback the way a model will read it", () => {
  const variants = [variant("A", "v1.html"), variant("B", "v2.html")];
  const feedback = normalizeFeedback(
    {
      winner: "B",
      marks: [
        { id: 1, variant: "A", selector: "h1.hero", snippet: "La navaja suiza", sentiment: "dislike", comment: "muy grande" },
      ],
    },
    variants,
    "ab12cd34ef56",
    3,
    "Landing",
  );
  const text = summarizeFeedback(feedback);
  assert.match(text, /^Ronda 3 · Landing · 1 marca/);
  assert.match(text, /Ganadora: B \(v2\.html\)/);
  assert.match(text, /1\. \[A\] DISLIKE · h1\.hero/);
  assert.match(text, /dice: «La navaja suiza»/);
  assert.match(text, /pide: muy grande/);
});

test("summarizes an unvoted multi-variant board", () => {
  const feedback = normalizeFeedback({}, [variant("A"), variant("B")], "ab12cd34ef56", 1, "Landing");
  assert.match(summarizeFeedback(feedback), /Ganadora: sin elegir/);
});

test("round files are zero padded and safe", () => {
  assert.equal(roundFile(1), "round-01.json");
  assert.equal(roundFile(12), "round-12.json");
  assert.equal(roundFile(0), "round-01.json");
  assert.equal(roundFile(Number.NaN), "round-01.json");
});

test("browser preference defaults to the system browser", () => {
  assert.equal(browserPreference(undefined), "default");
  assert.equal(browserPreference(""), "default");
  assert.equal(browserPreference("firefox"), "default");
  assert.equal(browserPreference("chrome"), "chrome");
  assert.equal(browserPreference(" CHROME "), "chrome");
  assert.equal(browserPreference("app"), "chrome");
});

test("await claims a pending round even from an ended session", () => {
  const ended = { id: "a", createdAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T01:00:00Z", pendingRound: 2 };
  const open = { id: "b", createdAt: "2026-01-01T02:00:00Z" };
  assert.equal(pickAwaitSession([ended, open])?.id, "a");
  assert.equal(pickAwaitSession([open])?.id, "b");
  assert.equal(pickAwaitSession([{ ...open, endedAt: "x" }]), null);
  assert.equal(
    pickAwaitSession([
      { id: "old", createdAt: "2026-01-01T00:00:00Z", endedAt: "z", pendingRound: 1 },
      { id: "new", createdAt: "2026-01-02T00:00:00Z", endedAt: "z", pendingRound: 3 },
    ])?.id,
    "new",
  );
});

test("parses the Windows default-browser handler", () => {
  assert.equal(parseRegProgId("    ProgId    REG_SZ    FirefoxURL-308046B0AF4A39CB"), "FirefoxURL-308046B0AF4A39CB");
  assert.equal(parseRegProgId("nada"), null);
  assert.equal(
    parseRegCommand('    (Predeterminado)    REG_SZ    "C:\Program Files\Mozilla Firefox\firefox.exe" -osint -url "%1"'),
    '"C:\Program Files\Mozilla Firefox\firefox.exe" -osint -url "%1"',
  );
});

test("builds a browser command line with the url in place of %1", () => {
  const firefox = parseWindowsBrowserCommand('"C:\Program Files\Mozilla Firefox\firefox.exe" -osint -url "%1"', "http://127.0.0.1:4519/b/aa?k=aa");
  assert.deepEqual(firefox, {
    exe: "C:\Program Files\Mozilla Firefox\firefox.exe",
    args: ["-osint", "-url", "http://127.0.0.1:4519/b/aa?k=aa"],
  });
  const chrome = parseWindowsBrowserCommand('"C:\Chrome\chrome.exe" --single-argument %1', "http://x/1");
  assert.deepEqual(chrome, { exe: "C:\Chrome\chrome.exe", args: ["--single-argument", "http://x/1"] });
  const noPlaceholder = parseWindowsBrowserCommand('"C:\b\b.exe" --new-window', "http://y/2");
  assert.deepEqual(noPlaceholder?.args, ["--new-window", "http://y/2"]);
  const unquoted = parseWindowsBrowserCommand("C:\b\b.exe -url %1", "http://z/3");
  assert.deepEqual(unquoted, { exe: "C:\b\b.exe", args: ["-url", "http://z/3"] });
  assert.equal(parseWindowsBrowserCommand("", "http://z"), null);
});

test("session ids are 12 hex chars", () => {
  assert.equal(isSessionId("ab12cd34ef56"), true);
  assert.equal(isSessionId("AB12CD34EF56"), false);
  assert.equal(isSessionId("ab12"), false);
  assert.equal(isSessionId(null), false);
});

// --- selectorFor -----------------------------------------------------------
// A fake element tree is enough: the function only uses tagName,
// getAttribute, parentElement and children.

interface FakeEl {
  tagName: string;
  attributes: Record<string, string>;
  children: FakeEl[];
  parentElement: FakeEl | null;
  textContent: string;
  getAttribute(name: string): string | null;
}

function el(tagName: string, attributes: Record<string, string> = {}, children: FakeEl[] = [], textContent = ""): FakeEl {
  const node: FakeEl = {
    tagName: tagName.toUpperCase(),
    attributes,
    children: [],
    parentElement: null,
    textContent,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
  };
  for (const child of children) {
    child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

test("selector stops at the nearest id", () => {
  const button = el("button", { class: "cta primary" });
  el("section", { id: "hero" }, [button]);
  assert.equal(selectorFor(button), "#hero > button.cta");
});

test("selector adds nth-of-type only when siblings share the tag", () => {
  const first = el("p");
  const second = el("p", { class: "lead" });
  el("div", { class: "prose" }, [el("h2"), first, second]);
  assert.equal(selectorFor(first), "div.prose > p:nth-of-type(1)");
  assert.equal(selectorFor(second), "div.prose > p.lead:nth-of-type(2)");
});

test("selector is empty for non-elements and capped in depth", () => {
  assert.equal(selectorFor(null), "");
  assert.equal(selectorFor({}), "");
  let node = el("span", { class: "deep" });
  for (let i = 0; i < 12; i++) node = el("div", { class: `l${i}` }, [node]);
  const selector = selectorFor(node);
  assert.ok(selector.length > 0);
  assert.ok(selector.split(" > ").length <= 8);
});

test("snippet flattens whitespace and truncates", () => {
  assert.equal(snippetFor(el("p", {}, [], "  hola\n\n mundo ")), "hola mundo");
  const long = snippetFor(el("p", {}, [], "x".repeat(400)), 20);
  assert.equal(long.length, 20);
  assert.ok(long.endsWith("…"));
});
