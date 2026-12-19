/** OpenCode ACP client, permission policy, backend tools, settings UI, and card renderer tests. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { parsePluginSettings } from "../src/domain.ts";
import {
  probeOpenCodeAcp,
  resolvePermissionOutcome,
  runOpenCodeAcpTask,
} from "../src/opencode-acp.ts";
import { mountSettingsPage } from "../src/settings.ts";
import { COURSE_SCRAPE_ARCHITECT_TOOL_NAME, OPENCODE_ARCHITECT_TOOL_NAME, OPENCODE_CHILD_TOOL_NAME } from "../src/tool-names.ts";
import { mountLearningPathToolCard } from "../src/view/tool-renderers.ts";
import { makePath } from "./fixtures.ts";
import { createHost } from "./host.ts";
import { createViewFixture } from "./view-host.ts";

function fakeSpawn(handler: (msg: Record<string, unknown>, send: (obj: Record<string, unknown>) => void) => void) {
  return (() => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      killed: boolean;
      kill: () => boolean;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      if (!proc.killed) {
        proc.killed = true;
        queueMicrotask(() => proc.emit("close", 0, null));
      }
      return true;
    };

    const send = (obj: Record<string, unknown>) => {
      proc.stdout.write(`${JSON.stringify(obj)}\n`);
    };

    let buf = "";
    proc.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        handler(JSON.parse(line) as Record<string, unknown>, send);
      }
    });

    return proc;
  }) as unknown as NonNullable<Parameters<typeof runOpenCodeAcpTask>[0]["spawnProcess"]>;
}

async function eventually<T>(read: () => T | null | Promise<T | null>, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for asynchronous condition.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("parsePluginSettings validates opencodeAcp settings and rejects invalid modes", () => {
  const valid = parsePluginSettings({
    artifactDefaults: {},
    opencodeAcp: {
      enabled: true,
      command: " /usr/local/bin/opencode ",
      cwd: " /tmp/repo ",
      model: "devin/gemini-4-hydrogen",
      permissionMode: "full",
      enableForArchitect: true,
      enableForChildSessions: false,
    },
  });
  assert.deepEqual(valid.opencodeAcp, {
    enabled: true,
    command: "/usr/local/bin/opencode",
    cwd: "/tmp/repo",
    model: "devin/gemini-4-hydrogen",
    permissionMode: "full",
    enableForArchitect: true,
    enableForChildSessions: false,
    enableForNormalSessions: true,
  });

  assert.throws(() =>
    parsePluginSettings({
      artifactDefaults: {},
      opencodeAcp: { enabled: true, permissionMode: "sudo_everything" },
    }),
  );
});

test("resolvePermissionOutcome enforces full, workspace, and read_only authority", () => {
  const options = [
    { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-1", name: "Reject once", kind: "reject_once" },
  ];

  const shellCall = {
    options,
    toolCall: { kind: "execute", title: "Run npm test", rawInput: { command: "npm test" } },
  };
  assert.deepEqual(resolvePermissionOutcome(shellCall, "full", "/repo"), {
    outcome: { outcome: "selected", optionId: "allow-1" },
  });
  assert.deepEqual(resolvePermissionOutcome(shellCall, "read_only", "/repo"), {
    outcome: { outcome: "selected", optionId: "reject-1" },
  });

  const outsideWrite = {
    options,
    toolCall: {
      kind: "edit",
      title: "Edit outside file",
      locations: [{ path: "/etc/passwd" }],
    },
  };
  assert.deepEqual(resolvePermissionOutcome(outsideWrite, "workspace", "/repo"), {
    outcome: { outcome: "selected", optionId: "reject-1" },
  });
  assert.deepEqual(resolvePermissionOutcome(outsideWrite, "full", "/repo"), {
    outcome: { outcome: "selected", optionId: "allow-1" },
  });

  const insideRead = {
    options,
    toolCall: { kind: "fetch", title: "Fetch https://example.com" },
  };
  assert.deepEqual(resolvePermissionOutcome(insideRead, "read_only", "/repo"), {
    outcome: { outcome: "selected", optionId: "allow-1" },
  });
});

test("probeOpenCodeAcp and runOpenCodeAcpTask speak ACP JSON-RPC and auto-approve permissions", async () => {
  const seenMethods: string[] = [];
  let permissionResponse: unknown = null;

  const spawner = fakeSpawn((msg, send) => {
    const method = msg.method as string | undefined;
    if (method) seenMethods.push(method);
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "OpenCode", version: "2.4.5" },
        },
      });
    } else if (method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "ses_test_1",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: "default/model",
              options: [
                { value: "default/model", name: "Default" },
                { value: "devin/gemini-4-hydrogen", name: "Devin / Gemini 4 Hydrogen" },
              ],
            },
          ],
        },
      });
    } else if (method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ses_test_1",
          update: { sessionUpdate: "tool_call", kind: "fetch", title: "webfetch https://example.com" },
        },
      });
      // Request permission from the client and wait for the client's response before finishing.
      send({
        jsonrpc: "2.0",
        id: 99,
        method: "session/request_permission",
        params: {
          sessionId: "ses_test_1",
          toolCall: { kind: "execute", title: "Run verification script" },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "ses_test_1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Verified link and script output." },
            },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 15);
    } else if (msg.id === 99) {
      permissionResponse = msg.result;
    }
  });

  const probe = await probeOpenCodeAcp({ spawnProcess: spawner });
  assert.equal(probe.available, true);
  assert.equal(probe.agentName, "OpenCode");
  assert.equal(probe.agentVersion, "2.4.5");
  assert.equal(probe.models.length, 2);

  const result = await runOpenCodeAcpTask({
    prompt: "Check https://example.com and run checks.",
    cwd: process.cwd(),
    permissionMode: "full",
    model: "devin/gemini-4-hydrogen",
    spawnProcess: spawner,
  });
  assert.equal(result.sessionId, "ses_test_1");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.response, "Verified link and script output.");
  assert.deepEqual(result.toolsUsed, ["webfetch https://example.com"]);
  assert.deepEqual(permissionResponse, { outcome: { outcome: "selected", optionId: "allow_always" } });
  assert.ok(seenMethods.includes("session/set_config_option"));
});

test("runOpenCodeAcpTask ignores replayed transcript updates when loading a session", async () => {
  const spawner = fakeSpawn((msg, send) => {
    const method = msg.method as string | undefined;
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (method === "session/load") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ses_loaded",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old transcript" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_loaded" } });
    } else if (method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "ses_loaded",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new response" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  });

  const result = await runOpenCodeAcpTask({
    prompt: "Continue.",
    cwd: process.cwd(),
    permissionMode: "read_only",
    sessionId: "ses_loaded",
    spawnProcess: spawner,
  });
  assert.equal(result.response, "new response");
});

test("backend exposes opencode delegation tools to Architect and teacher/practice only when enabled", async () => {
  const path = makePath();
  const capturedRuns: string[] = [];
  const host = createHost({
    chats: [
      { id: "chat-1", title: "Teaching chat", createdAt: path.createdAt, updatedAt: path.updatedAt, kind: "teach", messages: [] },
      { id: "chat-unlinked", title: "Unlinked", createdAt: path.createdAt, updatedAt: path.updatedAt, kind: "teach", messages: [] },
    ],
    runOpenCodeTask: async (opts) => {
      capturedRuns.push(`${opts.permissionMode}:${opts.prompt}`);
      return {
        sessionId: "ses_mock_99",
        stopReason: "end_turn",
        response: "Read docs and verified tests.",
        truncated: false,
        toolsUsed: ["webfetch", "bash"],
      };
    },
    probeOpenCode: async () => ({
      available: true,
      command: "/usr/local/bin/opencode",
      agentName: "OpenCode",
      agentVersion: "2.4.5",
      models: [{ value: "devin/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
    }),
  });

  try {
    await host.call("architect.create", { requestId: "req-1" });
    assert.equal(
      (host.definitions.get("path-architect")?.tools ?? []).some((t) => t.name === OPENCODE_ARCHITECT_TOOL_NAME),
      false,
      "opencode_delegate is absent while disabled",
    );
    assert.equal(
      (host.definitions.get("path-architect")?.tools ?? []).some((t) => t.name === COURSE_SCRAPE_ARCHITECT_TOOL_NAME),
      false,
      "start_course_scrape is absent while disabled",
    );

    await host.call("settings.save", {
      artifactDefaults: {},
      opencodeAcp: {
        enabled: true,
        permissionMode: "full",
        enableForArchitect: true,
        enableForChildSessions: true,
        enableForNormalSessions: false,
      },
    });

    const architectTools = host.definitions.get("path-architect")?.tools ?? [];
    assert.ok(
      architectTools.some((t) => t.name === OPENCODE_ARCHITECT_TOOL_NAME),
      "enabling OpenCode ACP adds opencode_delegate to Path Architect",
    );
    assert.ok(
      architectTools.some((t) => t.name === COURSE_SCRAPE_ARCHITECT_TOOL_NAME),
      "enabling OpenCode ACP adds start_course_scrape to Path Architect",
    );
    assert.match(
      host.definitions.get("path-architect")?.instructions ?? "",
      /opencode_delegate/,
    );
    assert.match(
      host.definitions.get("path-architect")?.instructions ?? "",
      /Never perform bulk recursive crawling manually through `opencode_delegate`/,
    );

    const output = await host.runTool<{ details: { sessionId: string; response: string } }>(
      OPENCODE_ARCHITECT_TOOL_NAME,
      { task: "Inspect https://example.com" },
    );
    assert.equal(output.details.sessionId, "ses_mock_99");
    assert.deepEqual(capturedRuns, ["full:Inspect https://example.com"]);

    // Verify opencode.probe RPC
    const probed = await host.call<{ available: boolean; agentVersion: string }>("opencode.probe");
    assert.equal(probed.available, true);
    assert.equal(probed.agentVersion, "2.4.5");

    // Seed a path via save_learning_path and link chat-1 to test child session tools.
    const saved = await host.runTool<{ details: { pathId: string } }>("save_learning_path", {
      title: "Test path",
      goal: "Test goal",
      sourceSpine: { mode: "canonical", references: [{ title: "Ref", kind: "course" }] },
      modules: [{ title: "Mod 1", nodes: [{ type: "concept", title: "Node 1", goal: "Goal", sourceAnchor: { reference: "Ref" } }] }],
    });
    const listRes = await host.call<{ paths: { id: string }[] }>("paths.list");
    const pathId = saved.details.pathId || listRes.paths[0]!.id;
    const loaded = await host.call<{ path: typeof path }>("paths.get", { id: pathId });
    const nodeId = loaded.path.modules[0]!.nodes[0]!.id;
    await host.call("sessions.link", { pathId, nodeId, chatId: "chat-1", kind: "teaching" });

    assert.ok(
      host.nativeTools("chat-1", "teacher").some((t) => t.name === OPENCODE_CHILD_TOOL_NAME),
      "linked teacher chat receives learning_path_opencode_delegate",
    );
    assert.equal(
      host.nativeTools("chat-1", "prober").some((t) => t.name === OPENCODE_CHILD_TOOL_NAME),
      false,
      "prober does not receive opencode delegation",
    );
    assert.equal(
      host.nativeTools("chat-unlinked", "teacher").some((t) => t.name === OPENCODE_CHILD_TOOL_NAME),
      false,
      "unlinked chats stay untouched while enableForNormalSessions is false",
    );

    // Turning on enableForNormalSessions grants ONLY learning_path_opencode_delegate to normal teacher/practice chats.
    await host.call("settings.save", {
      artifactDefaults: {},
      opencodeAcp: {
        enabled: true,
        permissionMode: "full",
        enableForArchitect: true,
        enableForChildSessions: true,
        enableForNormalSessions: true,
      },
    });
    const normalTeacherTools = host.nativeTools("chat-unlinked", "teacher");
    assert.deepEqual(
      normalTeacherTools.map((t) => t.name),
      [OPENCODE_CHILD_TOOL_NAME],
      "normal unlinked teacher chat gets only OpenCode ACP delegation, never Learning Path state tools",
    );
    const normalExec = await normalTeacherTools[0]!.execute!(
      "call-normal",
      { task: "Check docs for normal session" } as never,
      new AbortController().signal,
    );
    assert.equal((normalExec.details as { sessionId: string }).sessionId, "ses_mock_99");
    assert.equal(
      host.nativeTools("chat-unlinked", "prober").length,
      0,
      "prober stays clean on normal sessions",
    );
  } finally {
    await host.cleanup();
    host.close();
  }
});

test("Architect start_course_scrape imports a validated corpus and notifies the originating conversation", async () => {
  const host = createHost({
    runOpenCodeTask: async (opts) => {
      assert.equal(opts.permissionMode, "full");
      fs.mkdirSync(path.join(opts.cwd!, "artifacts"), { recursive: true });
      fs.writeFileSync(path.join(opts.cwd!, "practice-index.json"), JSON.stringify({ schemaVersion: 1, sets: [] }), "utf8");
      fs.writeFileSync(
        path.join(opts.cwd!, "artifacts", "algebra-notes.md"),
        "# Algebra notes\n\n## Exponents\n\nPractice 1: simplify x^2x^3.\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(opts.cwd!, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          status: "complete",
          courseTitle: "Algebra",
          artifacts: [{
            path: "artifacts/algebra-notes.md",
            name: "Algebra — Notes",
            kind: "notes",
            description: "Course notes.",
            provenance: ["https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx — Algebra notes"],
            sourceUrls: ["https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx"],
          }],
          stats: { pagesFetched: 2, assetsDownloaded: 0 },
        }),
        "utf8",
      );
      return {
        sessionId: "ses_scrape",
        stopReason: "end_turn",
        response: "Scrape complete.",
        truncated: false,
        toolsUsed: ["write"],
      };
    },
  });

  try {
    await host.call("settings.save", {
      artifactDefaults: {},
      opencodeAcp: {
        enabled: true,
        permissionMode: "full",
        enableForArchitect: true,
        enableForChildSessions: true,
      },
    });
    const created = await host.call<{ conversation: { id: string } }>("architect.create", { requestId: "create-scrape" });
    const started = await host.runTool<{ details: { jobId: string; status: string } }>(
      COURSE_SCRAPE_ARCHITECT_TOOL_NAME,
      { url: "https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx" },
    );
    assert.ok(["queued", "running"].includes(started.details.status));

    const finished = await eventually(async () => {
      const listed = await host.call<{ scrapes: { id: string; status: string; importedSources?: { sourceId: string }[] }[] }>(
        "scrapes.list",
        { architectChatId: created.conversation.id },
      );
      return listed.scrapes.find((job) => job.id === started.details.jobId && job.status === "succeeded") ?? null;
    });
    const sourceId = finished.importedSources?.[0]?.sourceId;
    assert.ok(sourceId);
    const sources = await host.call<{ sources: { sourceId: string; name: string }[] }>("sources.list");
    assert.ok(sources.sources.some((source) => source.sourceId === sourceId && source.name === "Algebra — Notes"));

    const snapshot = await eventually(() => {
      const record = host.records.get(created.conversation.id);
      return record?.messages.some((message) => typeof message.content === "string" && message.content.includes("Background course scrape completed: Algebra"))
        ? record
        : null;
    });
    const completion = snapshot.messages.find((message) => typeof message.content === "string" && message.content.includes("Background course scrape completed: Algebra"));
    assert.match(String(completion?.content), new RegExp(sourceId!));
    assert.ok(host.events.some((event) => event.topic === "course-scrapes-changed"));
    assert.ok(host.events.some((event) => event.topic === "sources-changed"));
  } finally {
    await host.cleanup();
    host.close();
  }
});

test("Settings UI configures OpenCode ACP and tool renderer formats delegation cards", async () => {
  const fixture = createViewFixture();
  const originalCall = fixture.context.call;
  fixture.context.call = async (name: string, input?: unknown) => {
    if (name === "opencode.probe") {
      return {
        available: true,
        command: "/home/opc/.opencode/bin/opencode",
        agentName: "OpenCode",
        agentVersion: "2.4.5",
        currentModel: "devin/gemini-4-hydrogen",
        models: [{ value: "devin/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
      } as never;
    }
    return originalCall(name, input);
  };
  try {
    mountSettingsPage(fixture.context, fixture.root, fixture.context.signal);
    await fixture.flush();

    const enableRow = fixture
      .findLast("mountSettingsRows", (r) => r.props.rows.some((row: { key: string }) => row.key === "opencode-acp-enabled"))
      .props.rows.find((row: { key: string }) => row.key === "opencode-acp-enabled");
    await enableRow.onChange(true);
    await fixture.flush();
    assert.equal(fixture.settings.opencodeAcp?.enabled, true);
    assert.equal(fixture.settings.opencodeAcp?.permissionMode, "full");

    const probeBtn = fixture.findLast("mountButton", (r) => r.props.label === "Test OpenCode ACP");
    await probeBtn.props.onClick();
    await fixture.flush();
    assert.match(fixture.root.textContent ?? "", /Connected: OpenCode 2\.4\.5/);
    assert.match(fixture.root.textContent ?? "", /1 models detected/);

    // Compact card renderer
    const cardHost = fixture.root.ownerDocument.createElement("div");
    const unmount = mountLearningPathToolCard(fixture.context, cardHost, {
      toolName: OPENCODE_CHILD_TOOL_NAME,
      state: "output-available",
      output: { sessionId: "ses_abc1234567890", toolsUsed: ["webfetch", "bash"] },
    } as never);
    assert.match(cardHost.textContent ?? "", /Delegated to OpenCode ACP/);
    assert.match(cardHost.textContent ?? "", /webfetch, bash/);
    const unmountCard = await unmount;
    unmountCard?.();
  } finally {
    fixture.restore();
  }
});
