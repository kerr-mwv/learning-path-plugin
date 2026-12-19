/** Durable course scrape manager tests: validation/import, dedupe, cancellation,
 * restart resume, timeout continuation and Architect notification retry. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCourseScrapePrompt,
  createCourseScrapeManager,
} from "../src/course-scraper.ts";
import type { CourseScrapeManager, CourseScrapeManagerDeps } from "../src/course-scraper.ts";
import { parsePluginSettings } from "../src/domain.ts";
import type { PluginSettings } from "../src/domain.ts";
import { openLearningPathStore } from "../src/store.ts";
import type { LearningPathStore } from "../src/store.ts";
import type { OpenCodeRunOptions } from "../src/opencode-acp.ts";

function makeSettings(): PluginSettings {
  return parsePluginSettings({
    artifactDefaults: {},
    opencodeAcp: {
      enabled: true,
      command: "/bin/opencode",
      permissionMode: "full",
      enableForArchitect: true,
      enableForChildSessions: true,
    },
  });
}

function fixture(): { directory: string; store: LearningPathStore; cleanup: () => void } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "learning-path-scrape-"));
  return {
    directory,
    store: openLearningPathStore(directory),
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

async function eventually<T>(read: () => T | null, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for asynchronous condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function writeCompleteCorpus(cwd: string, markdown = "# Algebra notes\n\n![graph](assets/graph.png)\n\n<img src=\"assets/graph.png\" alt=\"graph\">\n\nPractice 1.1.\n"): void {
  fs.mkdirSync(path.join(cwd, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(cwd, "assets"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "practice-index.json"), JSON.stringify({ schemaVersion: 1, sets: [] }), "utf8");
  fs.writeFileSync(path.join(cwd, "assets", "graph.png"), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(cwd, "artifacts", "algebra-notes.md"), markdown, "utf8");
  fs.writeFileSync(
    path.join(cwd, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      status: "complete",
      courseTitle: "Algebra",
      artifacts: [
        {
          path: "artifacts/algebra-notes.md",
          name: "Algebra — Notes and practice",
          kind: "notes",
          description: "Course notes with practice statements.",
          provenance: ["https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx — Algebra notes"],
          sourceUrls: ["https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx"],
        },
      ],
      stats: { pagesFetched: 3, filesFetched: 1, externalFetched: 0, bytesDownloaded: 100, assetsDownloaded: 1 },
      warnings: ["One duplicate page was skipped."],
    }, null, 2),
    "utf8",
  );
}

function managerDeps(
  directory: string,
  store: LearningPathStore,
  overrides: Partial<CourseScrapeManagerDeps> = {},
): CourseScrapeManagerDeps {
  const controller = new AbortController();
  return {
    dataDirectory: directory,
    store,
    settings: makeSettings,
    signal: controller.signal,
    sendToArchitect: async () => undefined,
    notificationRetryMs: 10,
    ...overrides,
  };
}

test("course scrape imports validated artifacts, rewrites assets, records progress and notifies Architect", async () => {
  const { directory, store, cleanup } = fixture();
  const sent: { chatId: string; text: string; requestId: string }[] = [];
  let attempts = 0;
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      assert.equal(options.permissionMode, "full");
      assert.ok(options.prompt.includes("external links only to depth 1"));
      writeCompleteCorpus(options.cwd!);
      return {
        sessionId: "ses_course_1",
        stopReason: "end_turn",
        response: "Course corpus complete.",
        truncated: false,
        toolsUsed: ["bash", "write"],
      };
    },
    sendToArchitect: async (chatId, text, requestId) => {
      attempts += 1;
      if (attempts === 1) throw new Error("Architect is busy");
      sent.push({ chatId, text, requestId });
    },
  }));

  try {
    const started = manager.start({
      architectChatId: "chat-architect",
      url: "https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx#top",
      focus: "I want a rigorous algebra path.",
    });
    assert.equal(started.deduplicated, false);
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.iterations, 1);
    assert.equal(finished.courseTitle, "Algebra");
    assert.deepEqual(finished.stats, {
      pagesFetched: 3,
      filesFetched: 1,
      externalFetched: 0,
      bytesDownloaded: 100,
      assetsDownloaded: 1,
    });
    assert.equal(finished.importedSources?.length, 1);

    const imported = finished.importedSources![0]!;
    assert.equal(imported.kind, "notes");
    const markdown = store.readSource(imported.sourceId);
    assert.ok(markdown);
    assert.match(markdown!, /!\[graph\]\(file:\/\/\/[^)]*assets\/graph\.png\)/);
    assert.doesNotMatch(markdown!, /\]\(assets\//);
    assert.doesNotMatch(markdown!, /src="assets\//);

    await eventually(() => sent.length === 1 ? sent[0]! : null);
    assert.equal(attempts, 2, "busy Architect notification is retried");
    assert.equal(sent[0]!.chatId, "chat-architect");
    assert.match(sent[0]!.text, /Background course scrape completed: Algebra/);
    assert.match(sent[0]!.text, new RegExp(imported.sourceId));
    assert.match(sent[0]!.text, /duplicate page/);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("course scrape rejects unsafe completion manifests without importing artifacts", async () => {
  const { directory, store, cleanup } = fixture();
  const sent: string[] = [];
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      fs.writeFileSync(path.join(options.cwd!, "artifacts", "ok.md"), "# Unsafe\n\n![missing](assets/missing.png)\n", "utf8");
      fs.writeFileSync(
        path.join(options.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "complete",
          artifacts: [{ path: "artifacts/ok.md", name: "Unsafe", kind: "notes", description: "Unsafe artifact", provenance: ["https://example.com/course"] }],
        }),
        "utf8",
      );
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
    sendToArchitect: async (_chatId, text) => {
      sent.push(text);
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /referenced asset is missing/);
    assert.equal(store.sources().length, 0, "invalid completion imports nothing");
    await eventually(() => sent.length === 1 ? sent[0]! : null);
    assert.match(sent[0]!, /Background course scrape failed/);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("repeated turns without a manifest fail instead of retrying in a tight loop", async () => {
  const { directory, store, cleanup } = fixture();
  let calls = 0;
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    errorRetryBaseMs: 1,
    runOpenCodeTask: async () => {
      calls += 1;
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "failed");
    assert.equal(calls, 3);
    assert.match(finished.error ?? "", /workspace contract/);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("completion artifact paths cannot escape the artifacts directory with dot segments", async () => {
  const { directory, store, cleanup } = fixture();
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      fs.writeFileSync(path.join(options.cwd!, "escaped.md"), "# Escaped\n", "utf8");
      fs.writeFileSync(
        path.join(options.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "complete",
          artifacts: [{
            path: "artifacts/../escaped.md",
            name: "Escaped",
            kind: "notes",
            description: "Dot-segment escape.",
            provenance: ["https://example.com/course"],
            sourceUrls: ["https://example.com/course"],
          }],
        }),
        "utf8",
      );
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /parent-directory segments/);
    assert.equal(store.sources().length, 0);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("completion artifacts containing symlink components are rejected", async () => {
  const { directory, store, cleanup } = fixture();
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      fs.writeFileSync(path.join(options.cwd!, "real.md"), "# Real\n", "utf8");
      fs.symlinkSync(path.join(options.cwd!, "real.md"), path.join(options.cwd!, "artifacts", "linked.md"));
      fs.writeFileSync(
        path.join(options.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "complete",
          artifacts: [{
            path: "artifacts/linked.md",
            name: "Linked",
            kind: "notes",
            description: "Symlinked artifact.",
            provenance: ["https://example.com/course"],
            sourceUrls: ["https://example.com/course"],
          }],
        }),
        "utf8",
      );
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /symlink/);
    assert.equal(store.sources().length, 0);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("completion manifests must carry machine-readable provenance", async () => {
  const { directory, store, cleanup } = fixture();
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      fs.writeFileSync(path.join(options.cwd!, "artifacts", "notes.md"), "# Notes\n", "utf8");
      fs.writeFileSync(
        path.join(options.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "complete",
          artifacts: [{ path: "artifacts/notes.md", name: "Notes", kind: "notes", description: "Notes without provenance." }],
        }),
        "utf8",
      );
      return { sessionId: "ses", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "failed");
    assert.match(finished.error ?? "", /provenance/);
    assert.equal(store.sources().length, 0);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("in-progress manifest counters are polled while one OpenCode invocation is still running", async () => {
  const { directory, store, cleanup } = fixture();
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    progressPollMs: 10,
    runOpenCodeTask: async (options) => {
      fs.writeFileSync(
        path.join(options.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "in_progress",
          courseTitle: "Algebra",
          stats: { pagesFetched: 7, filesFetched: 1, assetsDownloaded: 2 },
          warnings: ["A slow mirror is being avoided."],
        }),
        "utf8",
      );
      return new Promise((_, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    await eventually(() => manager.get(started.job.id)?.stats?.pagesFetched === 7 ? true : null);
    const progress = manager.get(started.job.id);
    assert.equal(progress?.courseTitle, "Algebra");
    assert.equal(progress?.stats?.assetsDownloaded, 2);
    assert.deepEqual(progress?.warnings, ["A slow mirror is being avoided."]);
    manager.cancel(started.job.id);
    await manager.waitForTerminal(started.job.id);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("active duplicate course scrapes are deduplicated and cancellation stays terminal", async () => {
  const { directory, store, cleanup } = fixture();
  const notifications: string[] = [];
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => new Promise((resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      // Intentionally never resolves unless aborted.
      void resolve;
    }),
    sendToArchitect: async (_chatId, text) => {
      notifications.push(text);
    },
  }));

  try {
    const first = manager.start({ architectChatId: "chat-one", url: "https://example.com/course#part" });
    const second = manager.start({ architectChatId: "chat-two", url: "https://example.com/course" });
    assert.equal(first.job.id, second.job.id);
    assert.equal(second.deduplicated, true);
    assert.deepEqual(second.job.architectChatIds, ["chat-one", "chat-two"]);

    const cancelled = manager.cancel(first.job.id);
    assert.equal(cancelled.status, "cancelled");
    const terminal = await manager.waitForTerminal(first.job.id);
    assert.equal(terminal.status, "cancelled");
    assert.equal(notifications.length, 0, "manual cancellation does not trigger a roadmap continuation");
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("running scrape resumes after manager restart without losing its workspace", async () => {
  const { directory, store, cleanup } = fixture();
  const sent: string[] = [];
  let calls = 0;
  const deps = managerDeps(directory, store, {
    sendToArchitect: async (_chatId, text) => {
      sent.push(text);
    },
  });
  const depsWithRunner: CourseScrapeManagerDeps = {
    ...deps,
    runOpenCodeTask: async (options: OpenCodeRunOptions) => {
      calls += 1;
      if (calls === 1) {
        fs.writeFileSync(path.join(options.cwd!, "state.json"), JSON.stringify({ frontier: ["https://example.com/course/next"] }), "utf8");
        return new Promise((_, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("activation stopped")), { once: true });
        });
      }
      assert.match(options.prompt, /continuation of an existing scrape/);
      writeCompleteCorpus(options.cwd!);
      return { sessionId: "ses_restart", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  };

  const firstManager = createCourseScrapeManager(depsWithRunner);
  let jobId: string;
  try {
    const started = firstManager.start({ architectChatId: "chat", url: "https://example.com/course" });
    jobId = started.job.id;
    await eventually(() => calls === 1 ? true : null);
    firstManager.dispose();

    const secondManager = createCourseScrapeManager({ ...depsWithRunner, signal: new AbortController().signal });
    try {
      const finished = await secondManager.waitForTerminal(jobId);
      assert.equal(finished.status, "succeeded");
      assert.equal(calls, 2);
      await eventually(() => sent.length === 1 ? sent[0]! : null);
    } finally {
      secondManager.dispose();
    }
  } finally {
    cleanup();
  }
});

test("OpenCode timeout is a checkpoint and continuation resumes the same session", async () => {
  const { directory, store, cleanup } = fixture();
  let calls = 0;
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      calls += 1;
      if (calls === 1) {
        const error = new Error("timeout") as Error & { timedOut?: boolean; sessionId?: string };
        error.timedOut = true;
        error.sessionId = "ses_resumable";
        throw error;
      }
      assert.equal(options.sessionId, "ses_resumable");
      assert.match(options.prompt, /continuation of an existing scrape/);
      writeCompleteCorpus(options.cwd!);
      return { sessionId: "ses_resumable", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", url: "https://example.com/course" });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.iterations, 2);
    assert.equal(calls, 2);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("PDF input is copied into the workspace and the prompt forbids link crawling from inside it", async () => {
  const { directory, store, cleanup } = fixture();
  const uploaded = store.saveSource({ name: "course.pdf", markdown: "# Course PDF\n\nPractice problems.\n" });
  let sawInputCopy = false;
  const manager = createCourseScrapeManager(managerDeps(directory, store, {
    runOpenCodeTask: async (options) => {
      sawInputCopy = fs.existsSync(path.join(options.cwd!, "input", "source.md"));
      assert.match(options.prompt, /Do not crawl links merely because they appear inside the PDF\/document/);
      writeCompleteCorpus(options.cwd!, "# Split course PDF\n\nProblem 1.\n");
      return { sessionId: "ses_pdf", stopReason: "end_turn", response: "done", truncated: false, toolsUsed: [] };
    },
  }));

  try {
    const started = manager.start({ architectChatId: "chat", sourceId: uploaded.reference.sourceId });
    const finished = await manager.waitForTerminal(started.job.id);
    assert.equal(finished.status, "succeeded");
    assert.equal(sawInputCopy, true);
  } finally {
    manager.dispose();
    cleanup();
  }
});

test("course scrape prompt encodes recursive scope, robots, provenance, assets and uncapped completion", () => {
  const prompt = buildCourseScrapePrompt({
    input: {
      type: "url",
      key: "url:https://example.com/course",
      label: "https://example.com/course",
      url: "https://example.com/course",
    },
    continuation: false,
  });
  assert.match(prompt, /Recursively scrape course-local instructional pages and subpages/);
  assert.match(prompt, /practice problems, solutions, assignment\/exam pages or PDFs/);
  assert.match(prompt, /robots\.txt/);
  assert.match(prompt, /Preserve provenance/);
  assert.match(prompt, /Download images, diagrams/);
  assert.match(prompt, /no numerical page, byte or total-time crawl cap/);
});
