/** Path Hub keyboard traversal tests.
 *
 * Mounted through the real Path Hub against the public-API test host. A tiny
 * focus shim supplies the activeElement/focus behaviour linkedom lacks; the
 * production code itself only uses standard DOM focus APIs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountPathHub } from "../src/view/path-hub.ts";
import { makePath } from "./fixtures.ts";
import { createViewFixture, fire, makeConversation, roadmapCard, setSelect } from "./view-host.ts";
import type { ViewFixture } from "./view-host.ts";

function installFocusShim(document: Document): () => void {
  let active: HTMLElement | null = null;
  const view = document.defaultView as unknown as { HTMLElement: typeof HTMLElement };
  const prototype = view.HTMLElement.prototype as unknown as { focus?: (...args: unknown[]) => void };
  const originalFocus = prototype.focus;
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => active ?? document.body,
  });
  prototype.focus = function focus(this: unknown, ...args: unknown[]) {
    active = this as HTMLElement;
    return originalFocus?.apply(this, args);
  };
  return () => {
    prototype.focus = originalFocus;
    Reflect.deleteProperty(document, "activeElement");
  };
}

function press(
  target: HTMLElement,
  key: string,
  init: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {},
): Event {
  const event = target.ownerDocument.createEvent("Event");
  event.initEvent("keydown", true, true);
  for (const [name, value] of Object.entries({ key, keyCode: 0, ...init })) {
    Object.defineProperty(event, name, { configurable: true, value });
  }
  target.dispatchEvent(event);
  return event;
}

async function mounted(fixture: ViewFixture): Promise<HTMLElement> {
  const container = fixture.root;
  fixture.context.signal.addEventListener("abort", () => container.replaceChildren());
  mountPathHub(fixture.context, container, fixture.context.signal);
  await fixture.flush();
  return container;
}

function activeElement(fixture: ViewFixture): HTMLElement {
  return fixture.root.ownerDocument.activeElement as HTMLElement;
}

test("opening the hub focuses it and plain Tab traverses visible controls", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [makeConversation("chat-architect")],
  });
  const restoreFocus = installFocusShim(fixture.root.ownerDocument);
  try {
    const container = await mounted(fixture);
    const hub = container.querySelector<HTMLElement>(".lp-hub")!;
    const pathSelect = container.querySelector<HTMLSelectElement>(".lp-path-select")!;
    const search = container.querySelector<HTMLInputElement>(".lp-search-input")!;
    const firstCard = roadmapCard(container, "n-holistic");

    assert.equal(hub.tabIndex, -1, "the hub is the programmatic keyboard entry point");
    assert.equal(activeElement(fixture), hub, "opening the view focuses the hub");

    let event = press(hub, "Tab");
    assert.equal(event.defaultPrevented, true, "the view handles plain Tab");
    assert.equal(activeElement(fixture), pathSelect, "Tab enters the first visible control");

    event = press(pathSelect, "Tab");
    assert.equal(event.defaultPrevented, true);
    assert.equal(activeElement(fixture), search, "Tab moves through the overview controls");

    // A text input still gives up plain Tab to the view (host Tab traversal is
    // provider-disabled in the app); Shift+Tab is deliberately not touched so
    // the host keeps its thinking-level shortcut.
    event = press(search, "Tab", { shiftKey: true });
    assert.equal(event.defaultPrevented, false, "Shift+Tab stays with the host");
    assert.equal(activeElement(fixture), search, "Shift+Tab does not move focus in the plugin");

    // Walk past the selects into the roadmap card buttons.
    const folder = container.querySelector<HTMLSelectElement>(".lp-overview-folder")!;
    const sort = container.querySelector<HTMLSelectElement>(".lp-overview-sort")!;
    press(search, "Tab");
    assert.equal(activeElement(fixture), folder);
    press(folder, "Tab");
    assert.equal(activeElement(fixture), sort);
    press(sort, "Tab");
    assert.equal(activeElement(fixture), firstCard, "Tab reaches the roadmap cards");

    // Closing the floating window hides its controls, so traversal skips them.
    const close = fixture.all("mountButton").find((button) => button.props.label === "Close")!;
    await close.props.onClick();
    await fixture.flush();
    assert.equal(container.querySelector<HTMLElement>(".lp-inspector-pane")!.hidden, true);
    firstCard.focus();
    press(firstCard, "Tab");
    assert.notEqual(
      activeElement(fixture).closest(".lp-inspector-pane"),
      container.querySelector(".lp-inspector-pane"),
      "hidden inspector controls are not focus targets",
    );
  } finally {
    restoreFocus();
    fixture.restore();
  }
});

test("arrow keys move between roadmap cards without changing the selected node", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [makeConversation("chat-architect")],
  });
  const restoreFocus = installFocusShim(fixture.root.ownerDocument);
  try {
    const container = await mounted(fixture);
    const first = roadmapCard(container, "n-holistic");
    const second = roadmapCard(container, "n-concept");
    const third = roadmapCard(container, "n-skill");
    const nextLaneFirst = roadmapCard(container, "n-contrast");
    const last = roadmapCard(container, "n-bridge");

    first.focus();
    let event = press(first, "ArrowRight");
    assert.equal(event.defaultPrevented, true);
    assert.equal(activeElement(fixture), second, "Right moves to the next card");
    assert.equal(first.getAttribute("aria-pressed"), "true", "moving focus does not select another node");
    assert.equal(second.getAttribute("aria-pressed"), "false");

    press(second, "ArrowRight");
    assert.equal(activeElement(fixture), third);
    press(third, "ArrowRight");
    assert.equal(activeElement(fixture), nextLaneFirst, "Right crosses into the next lane in DOM order");

    press(nextLaneFirst, "ArrowUp");
    assert.equal(activeElement(fixture), first, "Up lands on the same index in the previous lane");
    press(first, "ArrowDown");
    assert.equal(activeElement(fixture), nextLaneFirst);
    press(nextLaneFirst, "End");
    assert.equal(activeElement(fixture), last);
    press(last, "Home");
    assert.equal(activeElement(fixture), first);

    event = press(last, "ArrowLeft");
    assert.equal(event.defaultPrevented, true);
    assert.equal(activeElement(fixture).dataset.nodeId, "n-checkpoint", "Left moves backwards");
    press(first, "Home");
    press(roadmapCard(container, "n-concept"), "ArrowLeft");
    assert.equal(activeElement(fixture).dataset.nodeId, "n-holistic", "Left clamps at the first card");
    // At the first card, left stays put instead of wrapping into the overview.
    press(first, "Home");
    press(first, "ArrowLeft");
    assert.equal(activeElement(fixture), first);
  } finally {
    restoreFocus();
    fixture.restore();
  }
});

test("focus survives roadmap rebuilds and inspector select re-renders", async () => {
  const path = makePath();
  const fixture = createViewFixture({
    paths: [path],
    conversations: [makeConversation("chat-architect")],
  });
  const restoreFocus = installFocusShim(fixture.root.ownerDocument);
  try {
    const container = await mounted(fixture);
    const fastFocus = roadmapCard(container, "n-concept");
    fastFocus.focus();
    fixture.emit("paths-changed", { id: path.id });
    await fixture.flush();
    const restored = activeElement(fixture);
    assert.equal(restored.getAttribute("data-node-id"), "n-concept", "a refresh keeps focus on the same node card");
    assert.equal(restored.classList.contains("lp-roadmap-card"), true);
    assert.notEqual(restored, fastFocus, "the restored card is the rebuilt element");

    const progression = container.querySelector<HTMLSelectElement>('select[aria-label="Progression"]')!;
    progression.focus();
    setSelect(progression, "consolidated");
    await fixture.flush();
    await fixture.flush();
    const replacement = activeElement(fixture);
    assert.equal(replacement.tagName, "SELECT");
    assert.equal(replacement.getAttribute("aria-label"), "Progression", "focus returns to the rebuilt select");
    assert.notEqual(replacement, progression, "the inspector select was rebuilt");
    assert.equal((replacement as HTMLSelectElement).options.length, 3);
  } finally {
    restoreFocus();
    fixture.restore();
  }
});

test("closing the node window from inside it returns focus to the node card", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [makeConversation("chat-architect")],
  });
  const restoreFocus = installFocusShim(fixture.root.ownerDocument);
  try {
    const container = await mounted(fixture);
    const card = roadmapCard(container, "n-concept");
    card.focus();
    fire(card, "click");
    await fixture.flush();
    const detailsTab = container.querySelector<HTMLButtonElement>(".lp-tab")!;
    detailsTab.focus();
    const close = fixture.all("mountButton").find((button) => button.props.label === "Close")!;
    await close.props.onClick();
    await fixture.flush();
    assert.equal(container.querySelector<HTMLElement>(".lp-inspector-pane")!.hidden, true);
    assert.equal(activeElement(fixture), card, "focus returns to the roadmap card for the closed node");
  } finally {
    restoreFocus();
    fixture.restore();
  }
});

test("inspector tabs and resize grip are keyboard-operable", async () => {
  const fixture = createViewFixture({
    paths: [makePath()],
    conversations: [makeConversation("chat-architect")],
  });
  const restoreFocus = installFocusShim(fixture.root.ownerDocument);
  try {
    const container = await mounted(fixture);
    const hub = container.querySelector<HTMLElement>(".lp-hub")!;
    hub.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON() {} }) as DOMRect;
    fixture.emit("paths-changed", { id: "path-linear-algebra" });
    await fixture.flush();
    const pane = container.querySelector<HTMLElement>(".lp-inspector-pane")!;
    const initialWidth = pane.style.width;
    assert.equal(initialWidth, "490px", "the default half-width is measured from the hub");

    const details = [...container.querySelectorAll<HTMLButtonElement>(".lp-tab")].find((tab) =>
      /^Node details/.test(tab.textContent ?? ""),
    )!;
    const workspace = [...container.querySelectorAll<HTMLButtonElement>(".lp-tab")].find((tab) =>
      /^Workspace ledger/.test(tab.textContent ?? ""),
    )!;
    const workspaceBody = container.querySelector<HTMLElement>(".lp-workspace-body")!;
    details.focus();
    press(details, "ArrowRight");
    assert.equal(activeElement(fixture), workspace, "Right moves to the workspace tab");
    assert.equal(workspace.getAttribute("aria-pressed"), "true");
    assert.equal(workspaceBody.hidden, false, "the workspace tab is now shown");
    press(workspace, "ArrowLeft");
    assert.equal(activeElement(fixture), details);
    assert.equal(workspaceBody.hidden, true);

    const grip = container.querySelector<HTMLElement>(".lp-inspector-grip")!;
    assert.equal(grip.getAttribute("role"), "separator");
    assert.equal(grip.getAttribute("tabindex"), "0");
    assert.equal(grip.getAttribute("aria-hidden"), null);
    grip.focus();
    press(grip, "ArrowLeft");
    assert.equal(activeElement(fixture), grip);
    assert.equal(pane.style.width, "514px", "Left widens the window");
    press(grip, "ArrowRight");
    assert.equal(pane.style.width, "490px", "Right narrows the window");
    press(grip, "ArrowRight");
    assert.equal(pane.style.width, "466px", "Right narrows from the default too");
    press(grip, "Home");
    assert.equal(pane.style.width, initialWidth, "Home resets the default width");
  } finally {
    restoreFocus();
    fixture.restore();
  }
});
