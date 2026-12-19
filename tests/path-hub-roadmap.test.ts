/** Course roadmap tests.
 *
 * Mounted through the real Path Hub: the library opens first, one selected
 * course becomes a persistent-outline roadmap with separate Learn/Practice
 * columns, lesson rows open the focused lesson screen, and every widget still
 * disposes with the hub. No browser or model request.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountPathHub } from "../src/view/path-hub.ts";
import type { LearningPath } from "../src/domain.ts";
import { makePath } from "./fixtures.ts";
import { createViewFixture, fire, makeConversation, openFirstPath } from "./view-host.ts";

function snapshot(id: string) {
  return makeConversation(id);
}

/** `makePath` with the second module dropped, to model a one-module path. */
function singleModulePath(): LearningPath {
  const path = makePath();
  return { ...path, modules: [path.modules[0]!] };
}

async function mounted(fixture: ReturnType<typeof createViewFixture>): Promise<HTMLElement> {
  const container = fixture.root;
  fixture.context.signal.addEventListener("abort", () => container.replaceChildren());
  mountPathHub(fixture.context, container, fixture.context.signal);
  await fixture.flush();
  await fixture.flush();
  return container;
}

async function mountedRoadmap(fixture: ReturnType<typeof createViewFixture>): Promise<HTMLElement> {
  const container = await mounted(fixture);
  await openFirstPath(fixture);
  return container;
}

function unitCard(root: HTMLElement, index: number): HTMLElement {
  const card = root.querySelectorAll<HTMLElement>(".lp-unit-card")[index];
  assert.ok(card, `Missing unit card ${index}`);
  return card;
}

function lessonRowAt(root: HTMLElement, unitIndex: number, rowIndex: number): HTMLElement {
  const row = unitCard(root, unitIndex).querySelectorAll<HTMLElement>(".lp-learn-row")[rowIndex];
  assert.ok(row, `Missing lesson row ${rowIndex} in unit ${unitIndex}`);
  return row;
}

test("the library opens first and the course roadmap has no graph DOM or view toggle", async () => {
  for (const paths of [[singleModulePath()], [makePath()]]) {
    const fixture = createViewFixture({
      paths,
      conversations: [snapshot("chat-architect")],
    });
    try {
      await mounted(fixture);
      assert.equal(fixture.root.querySelector<HTMLElement>(".lp-library-screen")!.hidden, false, "the library is the first screen");
      assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, true, "no roadmap is forced open");
      assert.equal(fixture.all("mountTree").length, 0, "no tree widget is ever mounted");
      assert.equal(
        fixture.all("mountButton").some((entry) =>
          entry.props.label === "Roadmap view" || entry.props.label === "Graph view"),
        false,
        "the removed graph lens leaves no toggle behind",
      );
      assert.equal(fixture.root.querySelectorAll(".lp-graph-card, .lp-graph, .lp-graph-edges").length, 0, "no graph DOM is drawn");

      await openFirstPath(fixture);
      assert.equal(fixture.root.querySelector<HTMLElement>(".lp-library-screen")!.hidden, true);
      assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, false, "opening a course shows its roadmap");
      assert.ok(fixture.root.querySelector(".lp-course-layout"), "the roadmap renders without a toggle");
      assert.ok(fixture.root.querySelector(".lp-course-outline"), "the unit outline is persistent");
    } finally {
      fixture.restore();
    }
  }
});

test("the course roadmap renders unit outline plus Learn and honest Practice columns", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mountedRoadmap(fixture);

    assert.equal(fixture.all("mountTree").length, 0, "no tree widget is ever mounted");
    const outlineModules = fixture.root.querySelectorAll<HTMLElement>(".lp-course-outline .lp-outline-module");
    assert.equal(outlineModules.length, 2);
    assert.match(outlineModules[0]!.textContent ?? "", /Structure first/);
    assert.match(outlineModules[1]!.textContent ?? "", /Synthesis/);

    const units = fixture.root.querySelectorAll<HTMLElement>(".lp-course-main > .lp-unit-card");
    assert.equal(units.length, 2);
    assert.match(units[0]!.textContent ?? "", /Unit 1: Structure first/);
    assert.match(units[0]!.textContent ?? "", /1\/3 consolidated/);
    assert.match(units[1]!.textContent ?? "", /Unit 2: Synthesis/);
    assert.match(units[1]!.textContent ?? "", /0\/3 consolidated/);
    assert.match(units[0]!.textContent ?? "", /Learn/);
    assert.match(units[0]!.textContent ?? "", /Practice/);
    assert.match(units[0]!.textContent ?? "", /No structured practice corpus is attached to this unit yet\./);

    const firstRow = lessonRowAt(fixture.root, 0, 0);
    assert.match(firstRow.textContent ?? "", /Node n-holistic/);
    assert.match(firstRow.textContent ?? "", /OSTEP — chapter 26, section 27\.1, pages 301-320/);
    const secondRow = lessonRowAt(fixture.root, 0, 1);
    const rowBadges = fixture
      .all("mountBadge")
      .filter((badge) => secondRow.contains(badge.container))
      .map((badge) => badge.props.text);
    assert.deepEqual(rowBadges, ["Concept", "In progress"]);

    const board = fixture.root.querySelector<HTMLElement>(".lp-course-layout")!.textContent ?? "";
    assert.doesNotMatch(board, /%|streak|day|hour|due|next up/i, "no scheduling or ordering pressure");
    assert.doesNotMatch(board, /→/, "no drawn prerequisite edges");
  } finally {
    fixture.restore();
  }
});

test("a lesson row opens the focused lesson and keeps the roadmap selection state honest", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mountedRoadmap(fixture);

    const row = lessonRowAt(fixture.root, 1, 1);
    assert.equal(row.getAttribute("aria-pressed"), "false");
    fire(row, "click");
    await fixture.flush();

    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-lesson-screen")!.hidden, false, "the focused lesson replaces the roadmap");
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-roadmap-screen")!.hidden, true);
    const inspector = fixture.root.querySelector<HTMLElement>(".lp-inspector")!;
    assert.equal(inspector.dataset.nodeId, "n-checkpoint");
    const selected = fixture.root.querySelectorAll<HTMLElement>(".lp-roadmap-card-selected");
    assert.equal(selected.length, 1);
    assert.match(selected[0]!.textContent ?? "", /Node n-checkpoint/);
    assert.equal(selected[0]!.getAttribute("aria-pressed"), "true");
    assert.match(inspector.textContent ?? "", /Node n-checkpoint/);
  } finally {
    fixture.restore();
  }
});

test("aborting the hub while the roadmap is showing disposes its badges and DOM", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect")],
  });
  try {
    await mountedRoadmap(fixture);
    const roadmapBadges = fixture
      .all("mountBadge")
      .filter((badge) => badge.container.closest(".lp-course-layout") !== null);
    assert.ok(roadmapBadges.length >= 12, "every node carries type and progression badges");

    fixture.controller.abort();
    await fixture.flush();
    assert.equal(fixture.root.childElementCount, 0);
    assert.ok(
      roadmapBadges.every((badge) => badge.disposed >= 1),
      "roadmap badges are disposed through their signal",
    );
  } finally {
    fixture.restore();
  }
});

test("the continue card suggests the in-progress node and opens its lesson", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [snapshot("chat-architect")],
  });
  try {
    const root = await mountedRoadmap(fixture);
    const focus = root.querySelector<HTMLElement>(".lp-continue-card");
    assert.ok(focus, "the continue card renders above the units");
    const inProgress = makePath().modules.flatMap((module) => module.nodes).find((node) => node.progression === "in_progress");
    assert.ok(inProgress, "the fixture has an in-progress node");
    assert.match(focus.textContent ?? "", /Continue/);
    assert.match(focus.textContent ?? "", new RegExp(inProgress.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(focus.textContent ?? "", /Open lesson/);
    assert.equal(
      root.querySelector(".lp-course-outline")?.contains(focus) ?? false,
      false,
      "the suggestion belongs to the course content, not the outline",
    );

    fire(focus, "click");
    await fixture.flush();
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-lesson-screen")!.hidden, false);
    assert.equal(fixture.root.querySelector<HTMLElement>(".lp-inspector")!.dataset.nodeId, inProgress.id);
  } finally {
    fixture.restore();
  }
});
