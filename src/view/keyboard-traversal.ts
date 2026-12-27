/** Keyboard traversal helpers scoped to the plugin's own DOM.
 *
 * LearnHarness owns the application-wide Tab policy (plain Tab is not browser
 * focus traversal; Shift+Tab keeps its host thinking-level meaning; Escape is
 * owned by the host interaction layers). A plugin view therefore has to give
 * its own controls a keyboard entry point and a predictable focus order.
 *
 * These helpers only listen on plugin-owned elements and only move focus
 * among visible, enabled controls in that root. They never listen on
 * `document`/`window`, never handle Escape, and never interfere with focused
 * text fields or native selects while those controls own their keys.
 */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
  "[contenteditable='']",
  "[contenteditable='plaintext-only']",
].join(",");

/** True when an element is visible and enabled inside `root`. */
export function isTraversableElement(element: HTMLElement, root: HTMLElement): boolean {
  if (!root.contains(element)) return false;
  if (element.matches("[disabled], [aria-disabled='true']")) return false;
  if (element.getAttribute("tabindex") === "-1") return false;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.hasAttribute("inert") || node.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (node === root) break;
  }
  const view = element.ownerDocument.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    try {
      const style = view.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
        return false;
      }
    } catch {
      // A partial DOM shim may not implement computed styles; hidden attrs above still apply.
    }
  }
  return true;
}

/** All keyboard-focusable controls in the plugin root, in DOM/reading order. */
export function focusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) =>
    isTraversableElement(element, root),
  );
}

/** Focus a plugin control and bring it into view without jumping the page. */
export function focusElement(element: HTMLElement, options: { scroll?: boolean } = {}): void {
  element.focus({ preventScroll: true });
  if (options.scroll !== false) {
    element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

/**
 * Plain Tab moves focus through the Path Hub's visible controls, wrapping at
 * the ends. The host provider prevents the browser's Tab default before this
 * listener runs, so `event.defaultPrevented` is not a reason to skip here.
 *
 * Shift+Tab is intentionally not handled: the host uses it for the thinking
 * level shortcut, and a plugin view must not take that key away.
 */
export function attachSequentialTabTraversal(root: HTMLElement): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Tab") return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (!root.contains(event.target as Node)) return;
    const controls = focusableElements(root);
    if (controls.length === 0) return;
    const active = root.ownerDocument.activeElement as HTMLElement | null;
    const index = active
      ? controls.findIndex((control) => control === active || control.contains(active))
      : -1;
    const next = controls[(index + 1) % controls.length]!;
    event.preventDefault();
    event.stopPropagation();
    focusElement(next);
  };
  root.addEventListener("keydown", onKeyDown);
  return () => root.removeEventListener("keydown", onKeyDown);
}

/**
 * Roving arrow navigation for the roadmap's node cards:
 * - Left/Right move through cards in DOM order,
 * - Up/Down move to the same position in the previous/next module lane,
 * - Home/End jump to the first/last card.
 * Enter/Space keep their native button activation so selecting a node stays
 * the learner's explicit action.
 */
export function attachRoadmapArrowTraversal(root: HTMLElement): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return;
    const card = target.closest<HTMLElement>(".lp-roadmap-card");
    if (!card || !root.contains(card)) return;
    if (target.closest("input, textarea, select, [contenteditable]")) return;

    const key = event.key;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;

    const lanes = [...root.querySelectorAll<HTMLElement>(".lp-lane")]
      .map((lane) =>
        [...lane.querySelectorAll<HTMLElement>(".lp-roadmap-card")].filter((candidate) =>
          isTraversableElement(candidate, root),
        ),
      )
      .filter((cards) => cards.length > 0);
    const cards = lanes.flat();
    if (cards.length === 0) return;
    event.preventDefault();
    event.stopPropagation();

    if (key === "Home") {
      focusElement(cards[0]!);
      return;
    }
    if (key === "End") {
      focusElement(cards[cards.length - 1]!);
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const index = cards.indexOf(card);
      const next = Math.max(0, Math.min(cards.length - 1, index + (key === "ArrowRight" ? 1 : -1)));
      focusElement(cards[next]!);
      return;
    }
    let laneIndex = -1;
    let cardIndex = -1;
    for (let index = 0; index < lanes.length; index += 1) {
      const position = lanes[index]!.indexOf(card);
      if (position >= 0) {
        laneIndex = index;
        cardIndex = position;
        break;
      }
    }
    const nextLane = lanes[laneIndex + (key === "ArrowDown" ? 1 : -1)];
    if (!nextLane) return;
    focusElement(nextLane[Math.min(cardIndex, nextLane.length - 1)]!);
  };
  root.addEventListener("keydown", onKeyDown);
  return () => root.removeEventListener("keydown", onKeyDown);
}
