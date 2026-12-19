/** Structured practice integration tests.
 *
 * The scrape, Architect mapping, course corpus, practice RPCs, native tutor
 * tools and launch brief are exercised together against the in-process host.
 * OpenCode is replaced at its public runner seam; no model or network runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatRecord } from "learnharness-plugin-api";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { openLearningPathStore } from "../src/store.ts";
import { makePath, AT } from "./fixtures.ts";
import { createHost } from "./host.ts";
import type { TestHost } from "./host.ts";

const URL = "https://example.com/course";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function chat(id: string, kind: "teach" | "practice" = "teach"): ChatRecord {
  return { id, title: id, createdAt: AT, updatedAt: AT, messages: [], kind };
}

function writeStructuredScrape(cwd: string): void {
  fs.mkdirSync(path.join(cwd, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "assets"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "practice", "section-practice"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "practice", "unit-exam"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "artifacts", "notes.md"), "# Course notes\n\nExponents.\n", "utf8");
  fs.writeFileSync(path.join(cwd, "assets", "graph.png"), PNG);
  fs.writeFileSync(
    path.join(cwd, "practice", "section-practice", "problem-1.md"),
    "Simplify $x^2x^3$.\n\n![Graph](assets/graph.png)\n\n<img src=\"assets/graph.png\" alt=\"Graph\">\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(cwd, "practice", "section-practice", "problem-1.solution.md"),
    "Use the exponent rule: $x^5$.\n\n![Graph](assets/graph.png)\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(cwd, "practice", "section-practice", "problem-2.md"),
    "Simplify $(x^2)^3$.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(cwd, "practice", "unit-exam", "exam-1.md"),
    "Prove the exponent rule from repeated multiplication.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(cwd, "practice-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      sets: [
        {
          id: "section-practice",
          title: "Section 1 Practice",
          kind: "practice",
          sectionLabel: "1.1 Exponents",
          provenance: ["Course section 1.1 practice"],
          sourceUrls: [URL],
          problems: [
            {
              id: "problem-1",
              label: "Problem 1",
              prompt: "practice/section-practice/problem-1.md",
              solution: "practice/section-practice/problem-1.solution.md",
              assets: ["assets/graph.png"],
            },
            {
              id: "problem-2",
              label: "Problem 2",
              prompt: "practice/section-practice/problem-2.md",
              assets: [],
            },
          ],
        },
        {
          id: "unit-exam",
          title: "Unit 1 Exam",
          kind: "exam",
          sectionLabel: "Unit 1",
          provenance: ["Course unit exam"],
          sourceUrls: [URL],
          problems: [
            {
              id: "exam-1",
              label: "Exam 1",
              prompt: "practice/unit-exam/exam-1.md",
              assets: [],
            },
          ],
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(cwd, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      status: "complete",
      courseTitle: "Exponent Course",
      artifacts: [{
        path: "artifacts/notes.md",
        name: "Exponent notes",
        kind: "notes",
        description: "Course notes.",
        provenance: ["Exponent course notes"],
        sourceUrls: [URL],
      }],
      stats: { pagesFetched: 2, practiceSetCount: 2, practiceProblemCount: 3 },
    }),
    "utf8",
  );
}

async function eventually<T>(read: () => T | null | Promise<T | null>, timeoutMs = 2_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function hostWithAttachedPractice(chats: readonly ChatRecord[] = []): Promise<{
  host: TestHost;
  directory: string;
  jobId: string;
  setIds: Record<string, string>;
}> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-path-practice-"));
  openLearningPathStore(directory).savePath(makePath());
  const host = createHost({
    dataDirectory: directory,
    chats,
    runOpenCodeTask: async (options: { cwd?: string }) => {
      writeStructuredScrape(options.cwd!);
      return { sessionId: "ses-practice", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  });
  try {
    await host.call("settings.save", {
      artifactDefaults: {},
      opencodeAcp: { enabled: true, permissionMode: "full", enableForArchitect: true, enableForChildSessions: true },
    });
    await host.call("architect.create", { requestId: "practice-scrape-architect" });
    const started = await host.runTool<{ details: { jobId: string } }>("start_course_scrape", { url: URL });
    const jobId = started.details.jobId;
    await eventually(async () => {
      const listed = await host.call<{ scrapes: { id: string; status: string }[] }>("scrapes.list", {});
      return listed.scrapes.find((job) => job.id === jobId && job.status === "succeeded") ?? null;
    });
    const attached = await attachPractice(host, jobId);
    return { host, directory, jobId, setIds: attached };
  } catch (error) {
    host.close();
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function attachPractice(host: TestHost, jobId: string): Promise<Record<string, string>> {
  const result = await host.runTool<{
    isError?: boolean;
    details: { sets: { corpusSetId: string; extractionSetId: string }[] };
    content?: { text?: string }[];
  }>("attach_course_practice_corpus", {
    pathId: "path-linear-algebra",
    jobId,
    mappings: [
      { setId: "section-practice", target: { scope: "node", nodeId: "n-concept" } },
      { setId: "unit-exam", target: { scope: "module", moduleId: "module-synthesis", checkpointNodeId: "n-checkpoint" } },
    ],
  });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return Object.fromEntries(result.details.sets.map((set) => [set.extractionSetId, set.corpusSetId]));
}

function close(host: TestHost, directory: string): void {
  host.close();
  fs.rmSync(directory, { recursive: true, force: true });
}

async function runNative(
  tools: readonly AgentTool[],
  name: string,
  args: unknown,
): Promise<{ text: string; details: Record<string, unknown>; isError: boolean }> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `Missing native tool ${name}`);
  const result = await tool.execute!("call", args as never, new AbortController().signal);
  const content = result.content as { type: string; text?: string }[];
  return {
    text: content.find((part) => part.type === "text")?.text ?? "",
    details: (result.details ?? {}) as Record<string, unknown>,
    isError: result.isError === true,
  };
}

test("Architect lists, attaches and serves a real structured practice corpus with assets and hidden solutions", async () => {
  const { host, directory, jobId, setIds } = await hostWithAttachedPractice();
  try {
    const listed = await host.runTool<{
      details: { setCount: number; problemCount: number; sets: { setId: string; problemCount: number; problemLabels: string[] }[] };
      content: { text?: string }[];
    }>("list_course_scrape_practice_sets", { jobId });
    assert.equal(listed.details.setCount, 2);
    assert.equal(listed.details.problemCount, 3);
    assert.deepEqual(
      listed.details.sets.map((set) => [set.setId, set.problemCount]),
      [["section-practice", 2], ["unit-exam", 1]],
    );
    assert.deepEqual(listed.details.sets[0]!.problemLabels, ["Problem 1", "Problem 2"]);
    assert.doesNotMatch(listed.content.map((part) => part.text ?? "").join("\n"), /Simplify \$x\^2x\^3\$/, "metadata stays bounded");

    const practice = await host.call<{ sets: { id: string; title: string; unmapped: boolean; problemCount: number }[] }>(
      "practice.list",
      { pathId: "path-linear-algebra" },
    );
    assert.equal(practice.sets.length, 2);
    assert.ok(practice.sets.every((set) => set.unmapped === false));
    assert.ok(practice.sets.some((set) => set.id === setIds["section-practice"] && set.title === "Section 1 Practice"));

    const worksheet = await host.call<{
      worksheet: {
        problems: {
          id: string;
          state: string;
          promptMarkdown: string;
          solutionMarkdown?: string;
          hasSolution: boolean;
          assets: unknown[];
        }[];
      };
    }>("practice.worksheet", { pathId: "path-linear-algebra", setId: setIds["section-practice"] });
    assert.equal(worksheet.worksheet.problems.length, 2);
    const first = worksheet.worksheet.problems[0]!;
    assert.equal(first.state, "unattempted");
    assert.equal(first.hasSolution, true);
    assert.equal(first.solutionMarkdown, undefined, "worksheet prompts do not reveal solutions");
    assert.match(first.promptMarkdown, /data:image\/png;base64,/);
    assert.doesNotMatch(first.promptMarkdown, /\.\.\/\.\.\/assets/);
    assert.doesNotMatch(first.promptMarkdown, /src="assets\//);
    assert.deepEqual(first.assets, []);

    const withSolution = await host.call<{ problem: { solutionMarkdown?: string } }>("practice.readProblem", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
      problemId: "problem-1",
      includeSolution: true,
    });
    assert.match(withSolution.problem.solutionMarkdown ?? "", /Use the exponent rule/);
    assert.match(withSolution.problem.solutionMarkdown ?? "", /data:image\/png;base64,/);
  } finally {
    close(host, directory);
  }
});

test("invalid Architect mappings are rejected before any corpus is written", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-path-practice-invalid-"));
  openLearningPathStore(directory).savePath(makePath());
  const host = createHost({
    dataDirectory: directory,
    runOpenCodeTask: async (options: { cwd?: string }) => {
      writeStructuredScrape(options.cwd!);
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  });
  try {
    await host.call("settings.save", {
      artifactDefaults: {},
      opencodeAcp: { enabled: true, permissionMode: "full", enableForArchitect: true, enableForChildSessions: true },
    });
    await host.call("architect.create", { requestId: "invalid-mapping-architect" });
    const started = await host.runTool<{ details: { jobId: string } }>("start_course_scrape", { url: URL });
    const jobId = started.details.jobId;
    await eventually(async () => {
      const listed = await host.call<{ scrapes: { id: string; status: string }[] }>("scrapes.list", {});
      return listed.scrapes.find((job) => job.id === jobId && job.status === "succeeded") ?? null;
    });

    const rejected = await host.runTool<{ isError?: boolean; content: { text?: string }[] }>("attach_course_practice_corpus", {
      pathId: "path-linear-algebra",
      jobId,
      mappings: [
        { setId: "section-practice", target: { scope: "node", nodeId: "missing-node" } },
        { setId: "unit-exam", target: { scope: "module", moduleId: "module-synthesis", checkpointNodeId: "n-checkpoint" } },
      ],
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content.map((part) => part.text ?? "").join("\n"), /Unknown practice target node/);
    const wrongScope = await host.runTool<{ isError?: boolean; content: { text?: string }[] }>("attach_course_practice_corpus", {
      pathId: "path-linear-algebra",
      jobId,
      mappings: [
        { setId: "section-practice", target: { scope: "node", nodeId: "n-concept" } },
        { setId: "unit-exam", target: { scope: "node", nodeId: "n-checkpoint" } },
      ],
    });
    assert.equal(wrongScope.isError, true);
    assert.match(wrongScope.content.map((part) => part.text ?? "").join("\n"), /must target a module plus checkpoint node/);
    const practice = await host.call<{ sets: unknown[] }>("practice.list", { pathId: "path-linear-algebra" });
    assert.deepEqual(practice.sets, []);
  } finally {
    close(host, directory);
  }
});

test("native practice tutors see only mapped sets, read solutions as reference and record scoped progress", async () => {
  const { host, directory, setIds } = await hostWithAttachedPractice([
    chat("practice-concept", "practice"),
    chat("practice-checkpoint", "practice"),
    chat("teacher-concept", "teach"),
  ]);
  try {
    await host.call("sessions.link", {
      pathId: "path-linear-algebra",
      nodeId: "n-concept",
      chatId: "practice-concept",
      kind: "practice",
    });
    await host.call("sessions.link", {
      pathId: "path-linear-algebra",
      nodeId: "n-checkpoint",
      chatId: "practice-checkpoint",
      kind: "practice",
    });
    await host.call("sessions.link", {
      pathId: "path-linear-algebra",
      nodeId: "n-concept",
      chatId: "teacher-concept",
      kind: "teaching",
    });

    const conceptTools = host.nativeTools("practice-concept", "practice");
    const listed = await runNative(conceptTools, "learning_path_list_practice_sets", {});
    assert.equal(listed.details.setCount, 1);
    assert.equal((listed.details.sets as { setId: string }[])[0]!.setId, setIds["section-practice"]);

    const checkpointTools = host.nativeTools("practice-checkpoint", "practice");
    const checkpointSets = await runNative(checkpointTools, "learning_path_list_practice_sets", {});
    assert.equal(checkpointSets.details.setCount, 1);
    assert.equal((checkpointSets.details.sets as { setId: string }[])[0]!.setId, setIds["unit-exam"]);

    const read = await runNative(conceptTools, "learning_path_read_practice_problem", {
      setId: setIds["section-practice"],
      problemId: "problem-1",
      includeSolution: true,
    });
    assert.equal(read.isError, false);
    assert.match(String(read.details.promptMarkdown), /Simplify/);
    assert.match(String(read.details.promptMarkdown), /\[Image: Graph — shown in the learner worksheet\]/);
    assert.doesNotMatch(String(read.details.promptMarkdown), /data:image/, "tutor text does not carry megabytes of inlined image data");
    assert.match(String(read.details.solutionMarkdown), /Use the exponent rule/);

    const wrongScope = await runNative(conceptTools, "learning_path_update_practice_problem", {
      setId: setIds["unit-exam"],
      problemId: "exam-1",
      state: "attempted",
    });
    assert.equal(wrongScope.isError, true);
    assert.match(wrongScope.text, /not mapped/);

    const updated = await runNative(conceptTools, "learning_path_update_practice_problem", {
      setId: setIds["section-practice"],
      problemId: "problem-1",
      state: "solved",
      note: "Correct independent exponent-rule use.",
    });
    assert.equal(updated.isError, false);
    assert.equal(updated.details.changed, true);
    assert.ok(host.events.some((event) => event.topic === "practice-changed"));

    const stored = await host.call<{ problem: { state: string; stateNote?: string } }>("practice.readProblem", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
      problemId: "problem-1",
    });
    assert.equal(stored.problem.state, "solved");
    assert.equal(stored.problem.stateNote, "Correct independent exponent-rule use.");

    const reset = await runNative(conceptTools, "learning_path_update_practice_problem", {
      setId: setIds["section-practice"],
      problemId: "problem-1",
      state: "unattempted",
    });
    assert.equal(reset.isError, true);
    assert.match(reset.text, /state must be one of/);

    const teacherTools = host.nativeTools("teacher-concept", "teacher");
    assert.equal(
      teacherTools.some((tool) => tool.name === "learning_path_update_practice_problem"),
      false,
      "teaching sessions can read practice but cannot write problem state",
    );
  } finally {
    close(host, directory);
  }
});

test("remapping preserves problem progress and practice-focused launches carry exact validated ids", async () => {
  const { host, directory, jobId, setIds } = await hostWithAttachedPractice();
  try {
    await host.call("practice.updateProblem", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
      problemId: "problem-2",
      state: "needs_review",
      note: "Learner asked for another example.",
    });

    const base = structuredClone(makePath());
    const refined = {
      ...base,
      removeNodeIds: ["n-concept"],
      modules: base.modules.map((module) => module.id === "module-structure"
        ? { ...module, nodes: module.nodes.filter((node) => node.id !== "n-concept") }
        : module),
    };
    const saved = await host.runTool<{ isError?: boolean; details?: { error?: string } }>("save_learning_path", refined);
    assert.notEqual(saved.isError, true, JSON.stringify(saved.details));
    const afterRefinement = await host.call<{ sets: { id: string; unmapped: boolean; counts: Record<string, number> }[] }>(
      "practice.list",
      { pathId: "path-linear-algebra" },
    );
    const orphaned = afterRefinement.sets.find((candidate) => candidate.id === setIds["section-practice"])!;
    assert.equal(orphaned.unmapped, true, "explicit node removal makes the set visible as unmapped rather than deleting it");
    assert.equal(orphaned.counts.needs_review, 1, "the structural refinement preserves learner practice progress");

    const remapped = await host.runTool<{ isError?: boolean }>("remap_course_practice_set", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
      target: { scope: "node", nodeId: "n-skill" },
    });
    assert.notEqual(remapped.isError, true);
    const practice = await host.call<{ sets: { id: string; target: unknown; counts: Record<string, number> }[] }>(
      "practice.list",
      { pathId: "path-linear-algebra" },
    );
    const set = practice.sets.find((candidate) => candidate.id === setIds["section-practice"])!;
    assert.deepEqual(set.target, { scope: "node", nodeId: "n-skill" });
    assert.equal(set.counts.needs_review, 1, "remapping does not reset progress");
    const wrongRemap = await host.runTool<{ isError?: boolean }>("remap_course_practice_set", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
      target: { scope: "module", moduleId: "module-synthesis", checkpointNodeId: "n-checkpoint" },
    });
    assert.equal(wrongRemap.isError, true, "ordinary practice cannot be remapped to a module checkpoint");
    const stillNode = await host.call<{ sets: { id: string; target: unknown }[] }>(
      "practice.list",
      { pathId: "path-linear-algebra" },
    );
    assert.deepEqual(
      stillNode.sets.find((candidate) => candidate.id === setIds["section-practice"])!.target,
      { scope: "node", nodeId: "n-skill" },
      "a rejected remap leaves the previous mapping untouched",
    );

    const prepared = await host.call<{ prompt: string }>("sessions.prepare", {
      pathId: "path-linear-algebra",
      nodeId: "n-skill",
      kind: "practice",
      practiceFocus: { setId: setIds["section-practice"], problemId: "problem-2" },
    });
    assert.match(prepared.prompt, /Focus first on problem "Problem 2" \(problemId problem-2\)/);
    assert.match(prepared.prompt, new RegExp(`setId ${setIds["section-practice"]}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(prepared.prompt, /Current recorded state: needs_review/);
    assert.match(prepared.prompt, /Do not reveal the stored solution/);

    await assert.rejects(
      host.call("sessions.prepare", {
        pathId: "path-linear-algebra",
        nodeId: "n-holistic",
        kind: "practice",
        practiceFocus: { setId: setIds["section-practice"], problemId: "problem-2" },
      }),
      /not mapped to node/,
      "the backend rejects a focus on a node the set no longer targets",
    );
    await assert.rejects(
      host.call("sessions.prepare", {
        pathId: "path-linear-algebra",
        nodeId: "n-skill",
        kind: "teaching",
        practiceFocus: { setId: setIds["section-practice"] },
      }),
      /only launch a practice session/,
    );
    assert.ok(jobId.length > 0);
  } finally {
    close(host, directory);
  }
});

test("deleting a learning path deletes its copied practice corpus", async () => {
  const { host, directory, setIds } = await hostWithAttachedPractice();
  try {
    const worksheet = await host.call<{ worksheet: { problems: unknown[] } }>("practice.worksheet", {
      pathId: "path-linear-algebra",
      setId: setIds["section-practice"],
    });
    assert.equal(worksheet.worksheet.problems.length, 2);

    const deleted = await host.call<{ deleted: boolean; practiceCorpusDeleted: boolean }>("paths.delete", {
      pathId: "path-linear-algebra",
    });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.practiceCorpusDeleted, true);
    assert.equal(fs.existsSync(path.join(directory, "practice-corpora", "path-linear-algebra")), false);
    await assert.rejects(
      host.call("practice.list", { pathId: "path-linear-algebra" }),
      /Unknown path/,
    );
  } finally {
    close(host, directory);
  }
});
