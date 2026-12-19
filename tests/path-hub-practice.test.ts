/** Practice worksheet frontend tests.
 *
 * These mount the real Path Hub against the public-API fixture. They prove the
 * roadmap's real practice rows, focused worksheet loading, solution disclosure,
 * manual state correction, tutor focus handoff and live notification refetch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountPathHub } from "../src/view/path-hub.ts";
import { makePath } from "./fixtures.ts";
import { createViewFixture, fire, openFirstPath, setSelect } from "./view-host.ts";
import type { MountRecord, PracticeSetFixture, ViewFixture } from "./view-host.ts";

function practiceSets(pathId: string): PracticeSetFixture[] {
  return [
    {
      pathId,
      id: "corpus-section-practice",
      title: "Section 1 Practice",
      kind: "practice",
      sectionLabel: "1.1 Exponents",
      target: { scope: "node", nodeId: "n-concept" },
      provenance: ["Course section 1.1 practice"],
      problems: [
        {
          id: "problem-1",
          label: "Problem 1",
          state: "unattempted",
          promptMarkdown: "Simplify $x^2x^3$.\n\n![Graph](data:image/png;base64,abc)",
          solutionMarkdown: "Use the exponent rule: $x^5$.",
          hasSolution: true,
          assets: [],
        },
        {
          id: "problem-2",
          label: "Problem 2",
          state: "attempted",
          stateNote: "Stopped before simplifying the power.",
          promptMarkdown: "Simplify $(x^2)^3$.",
          hasSolution: false,
          assets: [{ path: "assets/large.png", name: "large.png", byteSize: 4_000_000, reason: "large" }],
        },
      ],
    },
    {
      pathId,
      id: "corpus-unit-exam",
      title: "Unit 1 Exam",
      kind: "exam",
      sectionLabel: "Unit 1",
      target: { scope: "module", moduleId: "module-synthesis", checkpointNodeId: "n-checkpoint" },
      provenance: ["Course unit exam"],
      problems: [{
        id: "exam-1",
        label: "Exam 1",
        state: "unattempted",
        promptMarkdown: "Prove the exponent rule.",
        hasSolution: false,
        assets: [],
      }],
    },
    {
      pathId,
      id: "corpus-unmapped",
      title: "Removed Section Practice",
      kind: "practice",
      target: { scope: "node", nodeId: "missing-node" },
      provenance: ["Old scrape"],
      problems: [{
        id: "old-1",
        label: "Old 1",
        state: "solved",
        promptMarkdown: "Old prompt.",
        hasSolution: false,
        assets: [],
      }],
    },
  ];
}

async function flushAll(fixture: ViewFixture, count = 7): Promise<void> {
  for (let index = 0; index < count; index += 1) await fixture.flush();
}

async function mounted(fixture: ViewFixture): Promise<HTMLElement> {
  mountPathHub(fixture.context, fixture.root, fixture.context.signal);
  await flushAll(fixture);
  await openFirstPath(fixture);
  await flushAll(fixture);
  return fixture.root;
}

function activeButtons(fixture: ViewFixture, label: string): MountRecord[] {
  return fixture.all("mountButton").filter((record) => record.disposed === 0 && record.props.label === label);
}

function clickButton(fixture: ViewFixture, label: string): void {
  const matches = activeButtons(fixture, label);
  assert.ok(matches.length > 0, `Missing active button ${label}`);
  matches.at(-1)!.props.onClick();
}

async function openPractice(fixture: ViewFixture, title = "Section 1 Practice"): Promise<void> {
  const row = [...fixture.root.querySelectorAll<HTMLElement>(".lp-practice-row")]
    .find((candidate) => candidate.textContent?.includes(title));
  assert.ok(row, `Missing practice row ${title}`);
  fire(row, "click");
  await flushAll(fixture);
}

function installNativeSessionHost(chatId: string): () => void {
  const previousFetch = globalThis.fetch;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const memory = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, String(value)),
      removeItem: (key: string) => void memory.delete(key),
      clear: () => memory.clear(),
      key: (index: number) => [...memory.keys()][index] ?? null,
      get length() { return memory.size; },
    } satisfies Storage,
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({ id: chatId, title: chatId }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;
  return () => {
    globalThis.fetch = previousFetch;
    if (previousStorage) Object.defineProperty(globalThis, "sessionStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  };
}

test("roadmap renders real practice rows and opens a focused worksheet without exposing solutions", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], practiceSets: practiceSets(path.id) });
  try {
    const container = await mounted(fixture);
    const roadmap = container.querySelector<HTMLElement>(".lp-roadmap-screen")!;
    assert.equal(roadmap.hidden, false);
    assert.match(roadmap.textContent ?? "", /Section 1 Practice/);
    assert.match(roadmap.textContent ?? "", /2 problems · 1 active · 1\.1 Exponents/);
    assert.match(roadmap.textContent ?? "", /Unit 1 Exam/);
    assert.match(roadmap.textContent ?? "", /Unmapped practice/);
    assert.match(roadmap.textContent ?? "", /Removed Section Practice/);

    await openPractice(fixture);
    const screen = container.querySelector<HTMLElement>(".lp-practice-screen")!;
    assert.equal(screen.hidden, false);
    assert.match(screen.textContent ?? "", /Section 1 Practice/);
    assert.match(screen.textContent ?? "", /Unattempted\s*1/);
    assert.match(screen.textContent ?? "", /Attempted\s*1/);
    assert.equal(screen.querySelectorAll(".lp-problem-card").length, 2);
    assert.equal(screen.querySelectorAll("select.lp-problem-state").length, 2);
    assert.match(screen.textContent ?? "", /Stopped before simplifying the power/);
    assert.match(screen.textContent ?? "", /large\.png · too large to inline · 3\.8 MB/);

    const markdown = fixture.all("mountMarkdown").filter((record) => record.disposed === 0).map((record) => String(record.props.text));
    assert.ok(markdown.some((text) => text.includes("Simplify $x^2x^3$")), "problem prompts mount through the host Markdown renderer");
    assert.ok(markdown.some((text) => text.includes("data:image/png;base64,abc")), "small assets arrive already inlined by the backend");
    assert.ok(!markdown.some((text) => text.includes("Use the exponent rule")), "solutions stay hidden until explicitly requested");

    const calls = fixture.calls.filter((call) => call.name === "practice.worksheet");
    assert.equal(calls.at(-1)?.input && (calls.at(-1)!.input as { setId: string }).setId, "corpus-section-practice");
  } finally {
    fixture.restore();
  }
});

test("showing a solution fetches it once, renders it through Markdown, and hide removes it", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], practiceSets: practiceSets(path.id) });
  try {
    await mounted(fixture);
    await openPractice(fixture);
    clickButton(fixture, "Show solution");
    await flushAll(fixture);

    const reads = fixture.calls.filter((call) => call.name === "practice.readProblem");
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0]!.input, {
      pathId: path.id,
      setId: "corpus-section-practice",
      problemId: "problem-1",
      includeSolution: true,
    });
    const activeMarkdown = fixture.all("mountMarkdown").filter((record) => record.disposed === 0).map((record) => String(record.props.text));
    assert.ok(activeMarkdown.some((text) => text.includes("Use the exponent rule: $x^5$.")));
    assert.ok(activeButtons(fixture, "Hide solution").length > 0);

    clickButton(fixture, "Hide solution");
    await flushAll(fixture, 2);
    const afterHide = fixture.all("mountMarkdown").filter((record) => record.disposed === 0).map((record) => String(record.props.text));
    assert.ok(!afterHide.some((text) => text.includes("Use the exponent rule: $x^5$.")));
    assert.equal(fixture.calls.filter((call) => call.name === "practice.readProblem").length, 1, "hiding does not refetch");
  } finally {
    fixture.restore();
  }
});

test("manual state correction calls the backend and refreshes worksheet counts", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], practiceSets: practiceSets(path.id) });
  try {
    const container = await mounted(fixture);
    await openPractice(fixture);
    const before = fixture.calls.filter((call) => call.name === "practice.updateProblem").length;
    const select = container.querySelector<HTMLSelectElement>(".lp-problem-card select.lp-problem-state");
    assert.ok(select, "Missing first problem state selector");
    setSelect(select, "solved");
    await flushAll(fixture, 10);

    const updates = fixture.calls.filter((call) => call.name === "practice.updateProblem");
    assert.equal(updates.length, before + 1);
    assert.deepEqual(updates.at(-1)!.input, {
      pathId: path.id,
      setId: "corpus-section-practice",
      problemId: "problem-1",
      state: "solved",
    });
    assert.equal(fixture.practiceSets[0]!.problems[0]!.state, "solved");
    assert.match(container.querySelector(".lp-practice-screen")!.textContent ?? "", /Solved\s*1/);
    assert.ok(fixture.calls.filter((call) => call.name === "practice.worksheet").length >= 2, "the worksheet refetches after a write");
  } finally {
    fixture.restore();
  }
});

test("set and problem tutor entries launch practice sessions with exact validated focus ids", async () => {
  const path = makePath();
  const restoreHost = installNativeSessionHost("practice-new");
  const fixture = createViewFixture({
    paths: [path],
    practiceSets: practiceSets(path.id),
    nativeChats: [{ id: "practice-new", title: "Practice", kind: "practice" }],
  });
  try {
    await mounted(fixture);
    await openPractice(fixture);
    clickButton(fixture, "Practice this set with tutor");
    await flushAll(fixture, 12);

    const preparations = fixture.calls.filter((call) => call.name === "sessions.prepare");
    assert.equal(preparations.length, 1);
    assert.deepEqual((preparations[0]!.input as { practiceFocus?: unknown }).practiceFocus, { setId: "corpus-section-practice" });
    assert.deepEqual(fixture.openedSessions, ["practice-new"]);

    activeButtons(fixture, "Get help on this problem")[0]!.props.onClick();
    await flushAll(fixture, 12);
    const allPreparations = fixture.calls.filter((call) => call.name === "sessions.prepare");
    assert.equal(allPreparations.length, 2);
    assert.deepEqual((allPreparations[1]!.input as { practiceFocus?: unknown }).practiceFocus, {
      setId: "corpus-section-practice",
      problemId: "problem-1",
    });
  } finally {
    fixture.restore();
    restoreHost();
  }
});

test("practice notifications refetch the open worksheet instead of trusting event payloads", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], practiceSets: practiceSets(path.id) });
  try {
    const container = await mounted(fixture);
    await openPractice(fixture);
    const worksheetsBefore = fixture.calls.filter((call) => call.name === "practice.worksheet").length;
    const firstSet = fixture.practiceSets[0]!;
    fixture.practiceSets[0] = {
      ...firstSet,
      problems: firstSet.problems.map((problem) => problem.id === "problem-1" ? { ...problem, state: "needs_review" as const } : problem),
    };
    fixture.emit("practice-changed", { pathId: path.id, setId: firstSet.id, problemId: "problem-1", state: "solved" });
    await flushAll(fixture, 10);

    assert.ok(fixture.calls.filter((call) => call.name === "practice.worksheet").length > worksheetsBefore);
    assert.match(container.querySelector(".lp-practice-screen")!.textContent ?? "", /Needs review\s*1/, "authoritative refetched state wins over the event payload");
  } finally {
    fixture.restore();
  }
});
