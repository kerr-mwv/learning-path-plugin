/** Path Hub frontend tests.
 *
 * Public-API test double only: the real view is mounted against a recorded host
 * UI and an in-memory JSON backend. These tests prove disposal, roadmap
 * rendering and navigation, Architect chat state, document-conversion failures and
 * `onResync` recovery without a browser or a model request.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginAgentSnapshot } from "learnharness-plugin-api";
import { mountPathHub } from "../src/view/path-hub.ts";
import { effectiveArtifact } from "../src/view/node-inspector.ts";
import { ARTIFACT_CATALOG } from "../src/domain.ts";
import type { LearningPath } from "../src/domain.ts";
import type { CourseScrapeJobView } from "../src/topics.ts";
import { makePath } from "./fixtures.ts";
import { createViewFixture, fire, makeConversation, openFirstPath, roadmapCard, selectRoadmapCard, setSelect } from "./view-host.ts";
import type { MountRecord, ViewFixture } from "./view-host.ts";

function assistant(text: string): PluginAgentSnapshot["messages"][number] {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
  } as unknown as PluginAgentSnapshot["messages"][number];
}

function user(text: string): PluginAgentSnapshot["messages"][number] {
  return { role: "user", content: text, timestamp: Date.now() };
}

function snapshot(id: string, overrides: Partial<PluginAgentSnapshot> = {}): PluginAgentSnapshot {
  return makeConversation(id, overrides);
}

function liveButtons(fixture: ViewFixture): MountRecord[] {
  return fixture.all("mountButton");
}

async function mounted(fixture: ViewFixture, openPath = true): Promise<HTMLElement> {
  const container = fixture.root;
  fixture.context.signal.addEventListener("abort", () => container.replaceChildren());
  mountPathHub(fixture.context, container, fixture.context.signal);
  await fixture.flush();
  await fixture.flush();
  if (openPath && fixture.paths.size > 0) await openFirstPath(fixture);
  return container;
}

test("Path Hub mounts the course screens and disposes widgets, roadmap rows and listeners on unmount", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect", { messages: [assistant("Here is a plan.")] })],
  });
  try {
    const container = await mounted(fixture);

    assert.equal(fixture.all("mountTree").length, 0, "the host tree widget is not used for the roadmap");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, false, "a library course opens its roadmap");
    assert.match(
      container.querySelector<HTMLElement>(".lp-roadmap-screen .lp-course-page-title")!.textContent ?? "",
      /Linear algebra from canon roadmap/,
    );
    assert.equal(container.querySelectorAll(".lp-course-main > .lp-unit-card").length, 2, "makePath()'s two modules are units");
    const cards = container.querySelectorAll<HTMLElement>(".lp-roadmap-card");
    assert.equal(cards.length, 6, "every node is a Learn row");
    assert.ok(
      [...cards].every((card) => card.tagName === "BUTTON" && card.getAttribute("type") === "button"),
      "rows are real, keyboard-focusable buttons",
    );
    assert.equal(fixture.all("mountStandardComposer").length, 1);
    assert.equal(fixture.all("mountMarkdown").length, 1, "the stored Architect turn is rendered as Markdown");
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "Create a Path"));
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "Refine"));
    assert.ok(liveButtons(fixture).some((button) => button.props.label === "Upload PDF or text"));
    assert.ok(fixture.all("mountBadge").length >= 12, "node type and progression badges mount inside the rows");
    assert.match(container.querySelector(".lp-roadmap-screen")!.textContent ?? "", /6 roadmap nodes · 1 consolidated · 2 in progress/);

    const callsBefore = fixture.calls.length;
    fixture.controller.abort();
    await fixture.flush();

    assert.equal(container.childElementCount, 0, "the view root removes itself");
    assert.ok(fixture.records.length > 0);
    assert.ok(
      fixture.records.every((record) => record.disposed >= 1),
      "every ctx.ui handle, including row badges, is disposed exactly through its signal",
    );

    fixture.emit("paths-changed", { id: path.id });
    fixture.resync();
    await fixture.flush();
    assert.equal(fixture.calls.length, callsBefore, "aborted listeners stop refetching");
  } finally {
    fixture.restore();
  }
});

test("lesson navigation survives roadmap refreshes and linked chats open directly", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);
    assert.deepEqual(
      [...fixture.root.querySelectorAll<HTMLElement>(".lp-roadmap-card")].map((card) => card.dataset.nodeId),
      ["n-holistic", "n-concept", "n-skill", "n-contrast", "n-checkpoint", "n-bridge"],
    );

    const initialArchitectCalls = fixture.calls.filter((call) => call.name.startsWith("architect")).length;
    selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();
    const inspector = fixture.root.querySelector<HTMLElement>(".lp-inspector")!;
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-lesson-screen")!.hidden, false, "the lesson replaces the roadmap");
    assert.equal(inspector.dataset.nodeId, "n-concept");
    assert.match(inspector.textContent ?? "", /Understand n-concept from first principles\./);
    assert.match(inspector.textContent ?? "", /OSTEP — chapter 26, section 27\.1, pages 301-320/);
    assert.match(inspector.textContent ?? "", /Skim the module overview and the running example\./);
    assert.match(inspector.textContent ?? "", /Why the framework recommends this/);
    assert.match(inspector.textContent ?? "", /Eliminates hand-waving/);
    assert.equal(
      inspector.querySelector<HTMLSelectElement>('select[aria-label="Artifact type"]')!.value,
      "micro_code",
    );

    const interleaved = liveButtons(fixture).find((button) => button.props.label === "Node n-holistic");
    assert.ok(interleaved, "interleaved prior nodes are followable links");
    await interleaved.props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, "n-holistic");

    // A path refresh rebuilds hidden roadmap rows; the selection belongs to the
    // hub, not the DOM, so the focused lesson remains intact.
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    await fixture.flush();
    assert.equal(
      fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId,
      "n-holistic",
      "refreshing the path never clears the focused lesson",
    );

    const breadcrumb = [...fixture.root.querySelectorAll<HTMLElement>(".lp-lesson-screen .lp-breadcrumb-button")][0]!;
    fire(breadcrumb, "click");
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, false, "the breadcrumb returns to the course roadmap");
    assert.equal(roadmapCard(fixture.root, "n-holistic").getAttribute("aria-pressed"), "true");
    assert.equal(roadmapCard(fixture.root, "n-concept").getAttribute("aria-pressed"), "false");

    // Child chats stay openable directly with one click from the inspector.
    selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();
    const open = liveButtons(fixture).find((button) => button.props.label === "Open chat");
    assert.ok(open, "a linked child chat exposes a direct Open chat button in the inspector");
    await open.props.onClick();
    assert.deepEqual(fixture.openedSessions, ["chat-1"]);
    assert.equal(
      fixture.calls.filter((call) => call.name.startsWith("architect")).length,
      initialArchitectCalls,
      "roadmap navigation never refetches or restarts the Architect",
    );
  } finally {
    fixture.restore();
  }
});

test("node inspector persists progression and artifact choices and refreshes badges and progress", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-concept");

    const progression = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!;
    setSelect(progression, "consolidated");
    await fixture.flush();
    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.updateNode").at(-1)?.input, {
      pathId: path.id,
      nodeId: "n-concept",
      progression: "consolidated",
    });
    assert.match(fixture.root.querySelector(".lp-roadmap-screen")!.textContent ?? "", /6 roadmap nodes · 2 consolidated · 1 in progress/);
    assert.ok(
      fixture
        .all("mountBadge")
        .some(
          (badge) =>
            badge.props.text === "Consolidated" &&
            badge.container.closest(".lp-roadmap-card")?.getAttribute("aria-pressed") === "true",
        ),
      "the selected card's progression badge updates with the record",
    );

    const artifact = fixture.root.querySelector<HTMLSelectElement>('select[aria-label="Artifact type"]')!;
    setSelect(artifact, "relational_map");
    await fixture.flush();
    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.updateNode").at(-1)?.input, {
      pathId: path.id,
      nodeId: "n-concept",
      artifactType: "relational_map",
    });
    const updated = fixture.paths.get(path.id)!;
    const node = updated.modules[0]!.nodes.find((candidate) => candidate.id === "n-concept")!;
    assert.equal(effectiveArtifact(updated, node), "relational_map");
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-artifact-justification")!.textContent ?? "",
      /Externalizes mental structure/,
    );

    // Clearing the override falls back to the path default and keeps the card justified.
    setSelect(artifact, "");
    await fixture.flush();
    const afterClear = fixture.paths.get(path.id)!;
    assert.equal(
      afterClear.modules[0]!.nodes.find((candidate) => candidate.id === "n-concept")!.artifactConfig,
      null,
    );
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-artifact-justification")!.textContent ?? "",
      /Crystallizes atomic hooks/,
      "the path default (retrieval cue) now supplies the justification",
    );
    assert.equal(ARTIFACT_CATALOG.length, 6);
  } finally {
    fixture.restore();
  }
});

test("Architect chat sends, shows busy state and adopts notification snapshots as Markdown turns", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [
      snapshot("chat-architect", { messages: [user("Build me a linear algebra path."), assistant("Here is a plan.")] }),
    ],
  });
  try {
    await mounted(fixture);
    assert.equal(fixture.all("mountMarkdown").length, 1);
    assert.equal(fixture.find("mountMarkdown").props.text, "Here is a plan.");

    const composer = fixture.find("mountStandardComposer");
    assert.equal(composer.props.composer.value, "");
    assert.equal(composer.props.composer.busy, false);
    assert.equal(typeof composer.props.composer.onStop, "function");
    assert.equal(typeof composer.props.dictation.onTranscript, "function");

    await composer.props.composer.onChange("Refine module two.");
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "Refine module two.");

    await composer.props.composer.onSend();
    await fixture.flush();
    const send = fixture.calls.filter((call) => call.name === "architect.send").at(-1);
    assert.ok(send);
    assert.deepEqual(
      { id: (send.input as { id: string }).id, text: (send.input as { text: string }).text },
      { id: "chat-architect", text: "Refine module two." },
    );
    assert.equal(fixture.find("mountStandardComposer").props.composer.busy, true);
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-architect-status")!.textContent ?? "",
      /Architect is thinking/,
    );

    const updated = structuredClone(fixture.conversations.get("chat-architect")!);
    updated.status = "idle";
    updated.messages = [...updated.messages, assistant("Module two now has a contrast node.")];
    fixture.conversations.set("chat-architect", updated);
    fixture.emit("architect-changed", { id: "chat-architect", kind: "state", status: "idle" });
    await fixture.flush();

    assert.equal(fixture.find("mountStandardComposer").props.composer.busy, false);
    assert.ok(
      fixture.all("mountMarkdown").some((markdown) => markdown.props.text === "Module two now has a contrast node."),
    );
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "");

    // Create a Path starts a fresh Architect conversation and opens the pane
    // without claiming refinement: the toggle label stays off.
    const create = liveButtons(fixture).find((button) => button.props.label === "Create a Path")!;
    await create.props.onClick();
    await fixture.flush();
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 0,
      "opening the composer must leave time to select a model before creating a conversation");
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false);
    assert.ok(
      liveButtons(fixture).every((button) => button.props.label !== "Refine Path · on"),
      "Create a Path leaves the Refine Path toggle off immediately, not only after the next repaint",
    );
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false,
      "a path refresh must not replace the new model-selection draft with the old chat");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, false,
      "Create a Path opens the Architect surface");
    assert.ok(
      liveButtons(fixture).every((button) => button.props.label !== "Refine Path · on"),
      "a fresh new-path draft is creation, not refinement: the Refine Path toggle stays off",
    );
  } finally {
    fixture.restore();
  }
});

test("active course scrapes appear as unfiled library cards and hide inside other folders", async () => {
  const scrape: CourseScrapeJobView = {
    id: "scrape-linear-algebra",
    input: {
      type: "url",
      label: "https://example.com/linear-algebra",
      url: "https://example.com/linear-algebra",
    },
    architectChatIds: ["chat-architect"],
    status: "running",
    iterations: 2,
    createdAt: "2026-01-31T09:30:00.000Z",
    updatedAt: "2026-01-31T09:35:00.000Z",
    startedAt: "2026-01-31T09:30:00.000Z",
    courseTitle: "Linear Algebra",
    stats: { pagesFetched: 8, filesFetched: 1, assetsDownloaded: 2 },
  };
  const fixture = createViewFixture({
    paths: [{ ...makePath(), folder: "math" }],
    conversations: [snapshot("chat-architect")],
    scrapes: [scrape],
  });
  try {
    const container = await mounted(fixture, false);
    assert.equal(container.querySelector<HTMLElement>(".lp-library-screen")!.hidden, false);
    const scrapeCard = () => container.querySelector<HTMLElement>(".lp-scrape-card");
    assert.ok(scrapeCard(), "an active scrape is visible in the library before any path exists");
    assert.match(scrapeCard()!.textContent ?? "", /Linear Algebra/);
    assert.match(scrapeCard()!.textContent ?? "", /unfiled until a roadmap is created/);
    assert.ok(
      fixture.calls.some((call) => call.name === "scrapes.list" &&
        (call.input as { architectChatId?: string }).architectChatId === undefined),
      "the library reads all scrape jobs rather than only one Architect conversation",
    );

    const folderRow = (label: string) => [...container.querySelectorAll<HTMLElement>(".lp-overview-folder-row")]
      .find((row) => (row.textContent ?? "").includes(label));
    fire(folderRow("math")!, "click");
    await fixture.flush();
    assert.equal(scrapeCard(), null, "a scrape is not filed inside Math merely because its subject is math");

    fire(folderRow("Unfiled")!, "click");
    await fixture.flush();
    assert.ok(scrapeCard(), "the scrape appears again under Unfiled");
  } finally {
    fixture.restore();
  }
});

test("Architect pane shows course scrape progress and cancels an active scrape", async () => {
  const scrape: CourseScrapeJobView = {
    id: "scrape-algebra",
    input: {
      type: "url",
      label: "https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx",
      url: "https://tutorial.math.lamar.edu/Classes/Alg/Alg.aspx",
    },
    architectChatIds: ["chat-architect"],
    status: "running",
    iterations: 3,
    createdAt: "2026-01-31T09:30:00.000Z",
    updatedAt: "2026-01-31T09:35:00.000Z",
    startedAt: "2026-01-31T09:30:00.000Z",
    courseTitle: "Algebra",
    stats: { pagesFetched: 12, filesFetched: 2, externalFetched: 1, assetsDownloaded: 4 },
    warnings: ["One duplicate practice page was skipped."],
  };
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect")],
    scrapes: [scrape],
  });
  try {
    const container = await mounted(fixture);
    await fixture.flush();
    const strip = container.querySelector<HTMLElement>(".lp-scrape-strip")!;
    assert.equal(strip.hidden, false);
    assert.match(strip.textContent ?? "", /Algebra/);
    assert.match(strip.textContent ?? "", /scraping/);
    assert.match(strip.textContent ?? "", /3 iterations · 12 pages · 2 files · 1 external · 4 assets/);
    assert.match(strip.textContent ?? "", /duplicate practice page/);
    assert.ok(
      fixture.calls.some((call) => call.name === "scrapes.list" &&
        (call.input as { architectChatId?: string }).architectChatId === "chat-architect"),
      "the pane reads authoritative scrape state for its own conversation",
    );

    const cancel = liveButtons(fixture).find((button) => button.props.label === "Cancel scrape");
    assert.ok(cancel, "active scrape exposes a separate cancel control");
    await cancel.props.onClick();
    await fixture.flush();
    await fixture.flush();
    assert.ok(
      fixture.calls.some((call) => call.name === "scrapes.cancel" && (call.input as { id: string }).id === "scrape-algebra"),
    );
    assert.match(strip.textContent ?? "", /cancelled/);
    assert.equal(
      liveButtons(fixture).some((button) => button.props.label === "Cancel scrape"),
      false,
      "terminal scrapes no longer expose cancellation",
    );

    const reads = fixture.calls.filter((call) => call.name === "scrapes.list").length;
    fixture.emit("course-scrapes-changed", { job: scrape });
    await fixture.flush();
    assert.ok(fixture.calls.filter((call) => call.name === "scrapes.list").length > reads,
      "scrape notifications refetch rather than trusting the event payload");
  } finally {
    fixture.restore();
  }
});

test("a new path chooses its Architect model before the conversation is created", async () => {
  const fixture = createViewFixture();
  try {
    await mounted(fixture);
    const composer = fixture.find("mountStandardComposer");
    assert.match(fixture.root.querySelector(".lp-model-hint")?.textContent ?? "", /configured default/);
    await composer.props.model.onChange({ provider: "custom", id: "chosen-architect" });
    assert.equal(composer.props.thinking.value, undefined);
    await composer.props.thinking.onChange("high");
    await composer.props.model.onChange({ provider: "custom", id: "another-model" });
    assert.equal(composer.props.thinking.value, undefined, "changing models clears incompatible thinking");
    await composer.props.model.onChange({ provider: "custom", id: "chosen-architect" });
    await composer.props.thinking.onChange("high");
    await liveButtons(fixture).find((button) => button.props.label === "Create a Path")!.props.onClick();
    assert.deepEqual(composer.props.model.value, { provider: "custom", id: "chosen-architect" },
      "opening an already-empty draft does not discard a model choice");
    await composer.props.composer.onChange("Teach me geometry");
    await composer.props.composer.onSend();
    await fixture.flush();
    const created = fixture.calls.find((call) => call.name === "architect.create");
    assert.deepEqual((created?.input as { model: unknown }).model,
      { provider: "custom", id: "chosen-architect", thinkingLevel: "high" });
    assert.ok(fixture.calls.some((call) => call.name === "architect.send"));
    assert.equal(composer.props.model.disabled, true, "the model is fixed for this conversation");
    await composer.props.composer.onStop();
    await fixture.flush();
    const newPath = liveButtons(fixture).find((button) => button.props.label === "Create a Path")!;
    await newPath.props.onClick();
    assert.equal(composer.props.model.disabled, false);
    assert.equal(composer.props.model.value, undefined);
    assert.equal(composer.props.thinking.value, undefined);
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 1);
  } finally {
    fixture.restore();
  }
});

test("Architect shows streamed reasoning and tool activity while a path is being built", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect", { status: "running" })] });
  try {
    await mounted(fixture);
    const progress = structuredClone(fixture.conversations.get("chat-architect")!);
    progress.partial = { role: "assistant", content: [
      { type: "thinking", thinking: "Map the chapter headings to the concepts." },
      { type: "toolCall", name: "read_uploaded_source_chunk", id: "call-1", arguments: {} },
      { type: "text", text: "Drafting the outline…" },
    ] } as unknown as PluginAgentSnapshot["partial"];
    fixture.conversations.set("chat-architect", progress);
    fixture.emit("architect-changed", { id: "chat-architect" });
    await fixture.flush();
    assert.match(fixture.root.querySelector(".lp-chat-reasoning")?.textContent ?? "", /Map the chapter headings/);
    assert.match(fixture.root.querySelector(".lp-chat-activity")?.textContent ?? "", /read_uploaded_source_chunk/);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Drafting the outline…"));
  } finally {
    fixture.restore();
  }
});

test("background refreshes keep the conversation in view and select the path it creates", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "Create a Path")!.props.onClick();
    const composer = fixture.find("mountStandardComposer");
    await composer.props.composer.onChange("Teach me shaders");
    await composer.props.composer.onSend();
    await fixture.flush();
    const created = fixture.calls.find((call) => call.name === "architect.create");
    assert.ok(created);
    const newChat = [...fixture.conversations.keys()].find((id) => id !== "chat-architect")!;
    const loads = () => fixture.calls.filter((call) => call.name === "architect.get" &&
      (call.input as { id: string }).id === "chat-architect").length;
    const before = loads();

    // Child-chat progress on the selected path must not switch the pane back.
    fixture.emit("paths-changed", { id: "path-linear-algebra" });
    await fixture.flush();
    assert.equal(loads(), before, "the running new conversation stays in view");

    // The new conversation saves its path: the hub selects it.
    const shaders = { ...makePath(), id: "path-shaders", title: "Shaders", architectChatId: newChat };
    fixture.paths.set(shaders.id, shaders);
    fixture.emit("paths-changed", { id: shaders.id, created: true });
    await fixture.flush();
    assert.equal(loads(), before);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, false);
    assert.match(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen .lp-course-page-title")!.textContent ?? "", /Shaders roadmap/);
  } finally {
    fixture.restore();
  }
});

test("Refine Path over an unsent draft opens the selected path's conversation", async () => {
  const fixture = createViewFixture({ paths: [makePath()], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "Create a Path")!.props.onClick();
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, false, "a new draft is open");
    const refine = () => liveButtons(fixture).find((button) => button.props.label === "Refine")!;
    // One press refines: the selected path's conversation replaces the draft.
    await refine().props.onClick();
    await fixture.flush();
    assert.equal(fixture.find("mountStandardComposer").props.model.disabled, true,
      "the path's existing conversation replaced the draft");
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 0);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, false,
      "the pane now refines the selected path");
    // The drawer's own close control dismisses it without losing the conversation.
    const closeArchitect = liveButtons(fixture).find((button) => button.props.label === "Close Architect")!;
    await closeArchitect.props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, true);
  } finally {
    fixture.restore();
  }
});

test("switching paths must not steal the pane from a running new-path conversation", async () => {
  const linear = { ...makePath(), updatedAt: "2026-02-03T00:00:00.000Z" };
  const geometry = { ...makePath(), id: "path-geometry", title: "Geometry", architectChatId: "chat-geometry" };
  const fixture = createViewFixture({
    paths: [linear, geometry],
    conversations: [snapshot("chat-architect"), snapshot("chat-geometry")],
  });
  try {
    await mounted(fixture);
    await liveButtons(fixture).find((button) => button.props.label === "Create a Path")!.props.onClick();
    const composer = fixture.find("mountStandardComposer");
    await composer.props.composer.onChange("Teach me shaders");
    await composer.props.composer.onSend();
    await fixture.flush();
    assert.equal(fixture.calls.filter((call) => call.name === "architect.create").length, 1);
    const geometryLoads = () => fixture.calls.filter((call) => call.name === "architect.get" &&
      (call.input as { id: string }).id === "chat-geometry").length;

    // The learner browses to another path while the new-path run is working.
    await liveButtons(fixture).find((button) => button.props.label === "Library")!.props.onClick();
    await fixture.flush();
    fire(fixture.root.querySelector<HTMLElement>('.lp-path-card[data-path-id="path-geometry"]')!, "click");
    await fixture.flush();
    await fixture.flush();
    assert.equal(geometryLoads(), 0,
      "selecting another path must not load its conversation over the run in progress");

    // Nor may a background refresh for that other path swap the pane away.
    fixture.emit("paths-changed", { id: "path-geometry" });
    await fixture.flush();
    assert.equal(geometryLoads(), 0,
      "a background refresh must not steal an unclaimed new-path conversation");
  } finally {
    fixture.restore();
  }
});

test("streamed progress re-renders only the live turn, not the committed history", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect", {
      status: "running",
      messages: [user("Build a path"), assistant("First outline."), assistant("Second outline.")],
    })],
  });
  try {
    await mounted(fixture);
    const historyMounts = () => fixture.all("mountMarkdown").filter((mount) =>
      mount.props.text === "First outline." || mount.props.text === "Second outline.").length;
    const initial = historyMounts();
    assert.equal(initial, 2);
    const fullReads = () => fixture.calls.filter((call) => call.name === "architect.get").length;
    const readsBefore = fullReads();
    for (const text of ["Draft…", "Draft, more…"]) {
      const progress = structuredClone(fixture.conversations.get("chat-architect")!);
      progress.partial = { role: "assistant", content: [{ type: "text", text }] } as unknown as PluginAgentSnapshot["partial"];
      fixture.conversations.set("chat-architect", progress);
      fixture.emit("architect-changed", { id: "chat-architect", messageCount: 3, partial: true });
      await fixture.flush();
    }
    assert.equal(historyMounts(), initial, "history markdown is not remounted per progress tick");
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Draft, more…"));
    assert.equal(fullReads(), readsBefore, "progress ticks never refetch the committed history");
    assert.equal(fixture.calls.filter((call) => call.name === "architect.progress").length, 2);

    // A committed message changes the count: the full conversation is reloaded.
    const committed = structuredClone(fixture.conversations.get("chat-architect")!);
    committed.messages = [...committed.messages, assistant("Third outline.")];
    delete committed.partial;
    committed.status = "idle";
    fixture.conversations.set("chat-architect", committed);
    fixture.emit("architect-changed", { id: "chat-architect", messageCount: 4, partial: false });
    await fixture.flush();
    assert.equal(fullReads(), readsBefore + 1);
    assert.ok(fixture.all("mountMarkdown").some((mount) => mount.props.text === "Third outline."));
    assert.ok(!fixture.root.querySelector(".lp-chat-partial"), "the finished partial is gone");
  } finally {
    fixture.restore();
  }
});

test("document upload surfaces conversion errors without saving and saves on success", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path], conversations: [snapshot("chat-architect")] });
  try {
    await mounted(fixture);
    const input = fixture.root.querySelector<HTMLInputElement>('.lp-architect-drawer input[type="file"]')!;
    assert.ok(input, "the Architect surface owns a native file picker");
    const file = new File(["not text"], "broken.pdf", { type: "application/pdf" });

    fixture.toMarkdown = async () => {
      throw new Error("Only UTF-8 text or a valid PDF can be converted.");
    };
    Object.defineProperty(input, "files", { configurable: true, value: { item: () => file } });
    fire(input, "change");
    await fixture.flush();

    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.equal(status().dataset.state, "error");
    assert.match(status().textContent ?? "", /Could not use broken\.pdf/);
    assert.match(status().textContent ?? "", /Only UTF-8 text or a valid PDF/);
    assert.equal(fixture.uploaded.length, 0, "a failed conversion never reaches sources.save");
    assert.equal(fixture.calls.filter((call) => call.name === "sources.save").length, 0);
    assert.equal(fixture.find("mountStandardComposer").props.composer.value, "", "the draft is untouched");

    const good = new File(["# Book"], "book.md", { type: "text/markdown" });
    fixture.toMarkdown = async () => ({
      name: "book.md",
      markdown: "# Book\n\nConverted content.",
      notices: ["Page 2 was image-only and was skipped."],
    });
    Object.defineProperty(input, "files", { configurable: true, value: { item: () => good } });
    fire(input, "change");
    await fixture.flush();

    assert.deepEqual(fixture.uploaded, [{ name: "book.md", markdown: "# Book\n\nConverted content." }]);
    assert.equal(status().dataset.state, "success");
    assert.match(status().textContent ?? "", /Added book\.md/);
    assert.match(status().textContent ?? "", /Page 2 was image-only/);
    assert.equal(fixture.calls.filter((call) => call.name === "sources.save").length, 1);
  } finally {
    fixture.restore();
  }
});

test("onResync re-reads paths and the Architect conversation after missed notifications", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect", { messages: [assistant("First plan.")] })],
  });
  try {
    await mounted(fixture);
    assert.match(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen .lp-course-goal")!.textContent ?? "", /Build durable/);

    const changed: LearningPath = {
      ...path,
      goal: "Updated goal after reconnect.",
      updatedAt: "2026-02-02T00:00:00.000Z",
    };
    fixture.paths.set(path.id, changed);
    const conversation = structuredClone(fixture.conversations.get("chat-architect")!);
    conversation.messages = [...conversation.messages, assistant("Recovered plan after reconnect.")];
    fixture.conversations.set("chat-architect", conversation);
    await fixture.flush();
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen .lp-course-goal")!.textContent ?? "",
      /Build durable/,
      "a missed notification leaves the view stale",
    );

    const before = fixture.calls.length;
    fixture.resync();
    await fixture.flush();
    const names = fixture.calls.slice(before).map((call) => call.name);
    assert.ok(names.includes("paths.list"));
    assert.ok(names.includes("paths.get"));
    assert.ok(names.includes("architect.get"));
    assert.match(
      fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen .lp-course-goal")!.textContent ?? "",
      /Updated goal after reconnect\./,
    );
    assert.ok(
      fixture.all("mountMarkdown").some((markdown) => markdown.props.text === "Recovered plan after reconnect."),
      "the Architect transcript recovers from the authoritative snapshot",
    );

    const callsAfterResync = fixture.calls.length;
    fixture.controller.abort();
    fixture.resync();
    await fixture.flush();
    assert.equal(fixture.calls.length, callsAfterResync, "resync listeners are released with the view");
  } finally {
    fixture.restore();
  }
});

test("the focused lesson docks the inspector in the lesson layout and the breadcrumb returns to the roadmap", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-holistic");
    await fixture.flush();

    const host = fixture.root.querySelector<HTMLElement>(".lp-lesson-inspector-host")!;
    const inspector = fixture.root.querySelector<HTMLElement>(".lp-inspector")!;
    assert.equal(inspector.parentElement, host, "the inspector is part of the focused lesson layout");
    assert.equal(inspector.dataset.nodeId, "n-holistic");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-lesson-screen")!.hidden, false);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, true);
    assert.ok(
      fixture.root.querySelector<HTMLElement>(".lp-lesson-rail .lp-outline-node-active"),
      "the lesson rail marks the current node",
    );

    // Background refreshes keep the same focused lesson rather than bouncing
    // the learner back to an overview.
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, "n-holistic");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-lesson-screen")!.hidden, false);

    const breadcrumb = fixture.root.querySelector<HTMLElement>(".lp-lesson-screen .lp-breadcrumb-button")!;
    fire(breadcrumb, "click");
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, false);
    assert.equal(roadmapCard(fixture.root, "n-holistic").getAttribute("aria-pressed"), "true");

    selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, "n-concept");
  } finally {
    fixture.restore();
  }
});

test("inspector shows module context, supports Back navigation on links, and Architect has a direct close control", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mounted(fixture);
    await selectRoadmapCard(fixture.root, "n-concept");
    await fixture.flush();

    const inspector = fixture.root.querySelector<HTMLElement>(".lp-inspector")!;
    assert.match(
      inspector.querySelector<HTMLElement>(".lp-inspector-module")?.textContent ?? "",
      /Structure first/,
      "inspector displays the node's parent module",
    );

    // Following an interleaved node link enables Back navigation.
    const interleaved = liveButtons(fixture).find((button) => button.props.label === "Node n-holistic")!;
    await interleaved.props.onClick();
    await fixture.flush();
    assert.equal(inspector.dataset.nodeId, "n-holistic");
    const back = liveButtons(fixture).find((button) => button.props.label === "← Back to Node n-concept");
    assert.ok(back, "inspector offers a Back link to the node jumped from");
    await back!.props.onClick();
    await fixture.flush();
    assert.equal(inspector.dataset.nodeId, "n-concept");

    // Opening Create a Path can be dismissed directly with Close Architect.
    await liveButtons(fixture).find((button) => button.props.label === "Create a Path")!.props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, false);
    const closeArchitect = liveButtons(fixture).find((button) => button.props.label === "Close Architect");
    assert.ok(closeArchitect, "Architect pane carries its own close button");
    await closeArchitect!.props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, true);
  } finally {
    fixture.restore();
  }
});

test("an empty library offers Create a Path without inventing a roadmap or inspector node", async () => {
  const fixture = createViewFixture();
  try {
    await mounted(fixture);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-library-screen")!.hidden, false);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, true, "creation starts as a closed drawer");
    assert.match(fixture.root.textContent ?? "", /Create a course roadmap from a source, PDF, or goal\./);
    assert.equal(fixture.root.querySelectorAll(".lp-roadmap-card").length, 0, "no empty roadmap is drawn without a path");

    const create = liveButtons(fixture).find((button) => button.props.label === "Create a Path")!;
    await create.props.onClick();
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-architect-drawer")!.hidden, false, "Create a Path opens the Architect drawer");
    assert.equal(fixture.conversations.size, 0, "opening a draft does not lock in the model yet");
    assert.equal(fixture.paths.size, 0, "the Architect creates paths through save_learning_path, not the library shell");
    assert.equal(fixture.all("mountMarkdown").length, 0);
  } finally {
    fixture.restore();
  }
});

test("Path Hub exports the selected path as JSON and Markdown from its menu", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    const exported: { format: string; filename: string; content: string }[] = [];
    mountPathHub(fixture.context, fixture.root, fixture.context.signal, {
      onExport(item) {
        exported.push(item);
      },
    });
    await fixture.flush();
    await fixture.flush();
    await openFirstPath(fixture);

    const exportButton = () =>
      fixture.findLast("mountButton", (record) => record.props.label === "Export");
    assert.notEqual(exportButton().props.disabled, true);
    await exportButton().props.onClick();
    const jsonMenu = fixture.findLast("openMenu");
    assert.equal(jsonMenu.props.label, "Export learning path");
    assert.equal(jsonMenu.props.preferredSide, "down");
    assert.deepEqual(
      jsonMenu.props.items.map((item: { key: string }) => item.key),
      ["export-json", "export-markdown"],
    );
    await jsonMenu.props.items.find((item: { key: string }) => item.key === "export-json").onSelect();
    await fixture.flush();

    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.export").at(-1)?.input, {
      pathId: path.id,
      format: "json",
    });
    assert.equal(exported.length, 1);
    assert.equal(exported[0]!.format, "json");
    assert.equal(exported[0]!.filename, "linear-algebra-from-canon.json");
    assert.equal(JSON.parse(exported[0]!.content).id, path.id);

    await exportButton().props.onClick();
    const markdownMenu = fixture.findLast("openMenu");
    await markdownMenu.props.items
      .find((item: { key: string }) => item.key === "export-markdown")
      .onSelect();
    await fixture.flush();

    assert.deepEqual(fixture.calls.filter((call) => call.name === "paths.export").at(-1)?.input, {
      pathId: path.id,
      format: "markdown",
    });
    assert.equal(exported.length, 2);
    assert.equal(exported[1]!.format, "markdown");
    assert.equal(exported[1]!.filename, "linear-algebra-from-canon.md");
    assert.match(exported[1]!.content, /^# Linear algebra from canon/);
  } finally {
    fixture.restore();
  }
});

test("Path Hub exposes no Export control when there is no selected path", async () => {
  const fixture = createViewFixture();
  try {
    mountPathHub(fixture.context, fixture.root, fixture.context.signal);
    await fixture.flush();
    assert.equal(
      fixture.all("mountButton").some((record) => record.props.label === "Export" && record.disposed === 0),
      false,
      "there is no meaningful course export before a course is open",
    );
    assert.equal(fixture.all("openMenu").length, 0);
  } finally {
    fixture.restore();
  }
});

test("Add to workspace converts the document and files it linked grounds to the node in view", async () => {
  const path = makePath();
  const fixture = createViewFixture({ paths: [path] });
  try {
    await mounted(fixture);
    selectRoadmapCard(fixture.root, "n-holistic");
    await fixture.flush();
    const button = liveButtons(fixture).find((record) => record.props.label === "Add to workspace");
    assert.ok(button, "the Architect surface carries the workspace upload affordance");

    await button!.props.onClick();
    const input = fixture.root.querySelector<HTMLInputElement>('.lp-architect-drawer input[type="file"]')!;
    assert.ok(input, "the affordance opens the shared native file picker");
    fixture.toMarkdown = async () => ({
      name: "paper.md",
      markdown: "# Paper\n\nConverted text.",
      notices: ["One image-only page was skipped."],
    });
    const file = new File(["# Paper"], "paper.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { configurable: true, value: { item: () => file } });
    fire(input, "change");
    await fixture.flush();
    await fixture.flush();

    const dialog = fixture.all("openDialog").at(-1)!;
    assert.match(String(dialog.props.title), /paper\.md/, "the filing dialog names the document");
    assert.match(
      fixture.root.textContent ?? "",
      /One image-only page was skipped/,
      "conversion notices surface in the dialog, as the sources flow surfaces them",
    );
    const save = liveButtons(fixture).find((record) => record.props.label === "Save to Workspace");
    assert.ok(save);
    assert.equal(save!.props.disabled, undefined, "conversion enables the save");
    assert.equal(fixture.uploaded.length, 0, "no library write before the learner confirms");

    await save!.props.onClick();
    await fixture.flush();
    await fixture.flush();

    const call = fixture.calls.filter((entry) => entry.name === "workspace.saveSource").at(-1);
    assert.deepEqual(call?.input, {
      pathId: "path-linear-algebra",
      name: "paper.md",
      markdown: "# Paper\n\nConverted text.",
      links: [{ to: "n-holistic", rel: "grounds" }],
    }, "the node in view is the default grounds link; one learner write files everything");
    assert.equal(fixture.uploaded.length, 1, "the document lives once, in the global library");

    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.match(status().textContent ?? "", /Filed paper\.md in the workspace/);
    assert.match(status().textContent ?? "", /One image-only page was skipped/);
    assert.equal(status().dataset.state, "success");
  } finally {
    fixture.restore();
  }
});

test("Add to workspace without a selected path declines in the status line", async () => {
  const fixture = createViewFixture({});
  try {
    await mounted(fixture);
    const button = liveButtons(fixture).find((record) => record.props.label === "Add to workspace");
    assert.ok(button, "the affordance stays available so it can explain itself");
    await button!.props.onClick();
    const input = fixture.root.querySelector<HTMLInputElement>('.lp-architect-drawer input[type="file"]')!;
    const file = new File(["# Paper"], "paper.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { configurable: true, value: { item: () => file } });
    fire(input, "change");
    await fixture.flush();

    const status = () => fixture.root.querySelector<HTMLElement>(".lp-upload-status")!;
    assert.match(status().textContent ?? "", /Select a path first/);
    assert.equal(status().dataset.state, "error");
    assert.equal(fixture.calls.filter((entry) => entry.name === "workspace.saveSource").length, 0);
    assert.equal(fixture.uploaded.length, 0, "declining writes nothing");
  } finally {
    fixture.restore();
  }
});
