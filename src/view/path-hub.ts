/** Path Hub view: library → course roadmap → focused lesson/practice screens.
 *
 * The screen controller owns navigation and data refresh. Focused management
 * details stay in the existing inspector/workspace components; creation stays
 * in the Architect drawer. Notifications are hints only and always refetch
 * authoritative state.
 */
import type {
  PluginFrontendContext,
  PluginWidgetHandle,
} from "learnharness-plugin-api";
import type {
  ArtifactType,
  ChildSessionKind,
  LearningPath,
  PathNode,
  PivotSuggestion,
  ProgressionState,
  WorkspaceManifest,
  WorkspaceItemLink,
} from "../domain.ts";
import { triggerBrowserDownload } from "../export.ts";
import type { ExportedLearningPath, ExportFormat } from "../export.ts";
import { createSessionLauncher } from "../session-launcher.ts";
import type { NativeSessionHost } from "../native-session-host.ts";
import { consumePathHubTarget, subscribePathHubTarget } from "../session-navigation.ts";
import type { SessionStatus } from "../session-types.ts";
import {
  ARTIFACT_TYPES,
  PROGRESSION_STATES,
  artifactCatalogEntry,
  formatSourceAnchor,
  recommendedArtifactsFor,
} from "../domain.ts";
import {
  EVENT_ARCHITECT_CHANGED,
  EVENT_PATHS_CHANGED,
  EVENT_PRACTICE_CHANGED,
  EVENT_SCRAPES_CHANGED,
  EVENT_WORKSPACE_CHANGED,
} from "../topics.ts";
import type { CourseScrapeJobView } from "../topics.ts";
import { createArchitectPane } from "./architect-pane.ts";
import { createPathsOverview } from "./paths-overview.ts";
import { createNodeInspector } from "./node-inspector.ts";
import type { NodeInspectorChange } from "./node-inspector.ts";
import type { ErrorLedgerChange } from "./error-ledger.ts";
import { pivotDiscussionPrompt } from "./pivot-banner.ts";
import type { PivotDecision } from "./pivot-banner.ts";
import { openLinkExistingSessionDialog } from "./session-dialogs.ts";
import { createWorkspacePane } from "./workspace-pane.ts";
import type { AddNoteInput, AddSourceInput } from "./workspace-pane.ts";
import {
  NODE_TYPE_COLORS,
  NODE_TYPE_LABELS,
  PROGRESSION_COLORS,
  PROGRESSION_LABELS,
  artifactLabel,
} from "./labels.ts";

/** The backend's `paths.list` projection; mirrored by the backend/test host. */
export interface PathSummary {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly updatedAt: string;
  readonly moduleCount: number;
  readonly nodeCount: number;
  readonly sourceMode: "canonical" | "uploaded";
  readonly sourceTitles: readonly string[];
  readonly nodeStates: Readonly<Record<ProgressionState, number>>;
  readonly pendingPivotCount: number;
  readonly unresolvedErrorCount: number;
  readonly tags: readonly string[];
  readonly folder: string | null;
  readonly architectChatId?: string | null;
}

interface PathsListResult {
  readonly paths: readonly PathSummary[];
}

interface PathResult {
  readonly path: LearningPath | null;
}

type PracticeState = "unattempted" | "attempted" | "solved" | "needs_review";
type PracticeKind = "practice" | "assignment" | "exam";

type PracticeTargetView =
  | { readonly scope: "node"; readonly nodeId: string }
  | { readonly scope: "module"; readonly moduleId: string; readonly checkpointNodeId: string };

interface PracticeSetSummaryView {
  readonly id: string;
  readonly title: string;
  readonly kind: PracticeKind;
  readonly sectionLabel?: string;
  readonly target: PracticeTargetView;
  readonly problemCount: number;
  readonly counts: Readonly<Record<PracticeState, number>>;
  readonly provenance: readonly string[];
  readonly unmapped: boolean;
}

interface PracticeAssetView {
  readonly path: string;
  readonly name: string;
  readonly byteSize: number;
  readonly reason: "large" | "unsupported";
}

interface PracticeProblemView {
  readonly id: string;
  readonly label: string;
  readonly state: PracticeState;
  readonly stateNote?: string;
  readonly promptMarkdown: string;
  readonly solutionMarkdown?: string;
  readonly hasSolution: boolean;
  readonly assets: readonly PracticeAssetView[];
}

interface PracticeWorksheetView {
  readonly set: PracticeSetSummaryView;
  readonly problems: readonly PracticeProblemView[];
}

function element<K extends keyof HTMLElementTagNameMap>(
  document: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function nodeById(path: LearningPath, nodeId: string | null): PathNode | null {
  if (!nodeId) return null;
  for (const module of path.modules) {
    const node = module.nodes.find((candidate) => candidate.id === nodeId);
    if (node) return node;
  }
  return null;
}

function moduleForNode(path: LearningPath, nodeId: string): LearningPath["modules"][number] | null {
  return path.modules.find((module) => module.nodes.some((node) => node.id === nodeId)) ?? null;
}

function countNodes(path: LearningPath): { total: number; consolidated: number; inProgress: number } {
  let total = 0;
  let consolidated = 0;
  let inProgress = 0;
  for (const module of path.modules) {
    for (const node of module.nodes) {
      total += 1;
      if (node.progression === "consolidated") consolidated += 1;
      if (node.progression === "in_progress") inProgress += 1;
    }
  }
  return { total, consolidated, inProgress };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function practiceNodeId(set: PracticeSetSummaryView): string {
  return set.target.scope === "node" ? set.target.nodeId : set.target.checkpointNodeId;
}

function practiceStateLabel(state: PracticeState): string {
  switch (state) {
    case "unattempted": return "Unattempted";
    case "attempted": return "Attempted";
    case "solved": return "Solved";
    case "needs_review": return "Needs review";
  }
}

function practiceStateColor(state: PracticeState): string {
  switch (state) {
    case "unattempted": return "var(--muted-foreground, #71717a)";
    case "attempted": return "var(--chart-3, #f59e0b)";
    case "solved": return "var(--chart-4, #10b981)";
    case "needs_review": return "var(--chart-6, #ef4444)";
  }
}

function bytesLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Mount the Path Hub into a plugin view container and return its cleanup. */
export interface PathHubOptions {
  readonly sessionHost?: NativeSessionHost;
  readonly onExport?: (exported: ExportedLearningPath) => void;
}

export function mountPathHub(
  ctx: PluginFrontendContext,
  container: HTMLElement,
  signal: AbortSignal,
  options: PathHubOptions = {},
): () => void {
  const document = container.ownerDocument;
  const root = element(document, "div", "lp-hub lp-course-hub");
  container.append(root);

  const hubError = element(document, "p", "lp-hub-error");
  hubError.setAttribute("role", "alert");
  hubError.hidden = true;
  root.append(hubError);

  const libraryScreen = element(document, "section", "lp-screen lp-library-screen");
  libraryScreen.setAttribute("aria-label", "Learning path library");
  const libraryHeader = element(document, "div", "lp-library-top");
  const libraryTitleBlock = element(document, "div");
  const libraryTitle = element(document, "h1", "lp-course-page-title", "Learning Paths");
  const librarySubtitle = element(document, "p", "lp-course-page-subtitle", "Courses organized by folder. Open one course roadmap at a time.");
  libraryTitleBlock.append(libraryTitle, librarySubtitle);
  const libraryActions = element(document, "div", "lp-course-actions");
  const libraryCreateHost = element(document, "span", "lp-button-host");
  libraryActions.append(libraryCreateHost);
  libraryHeader.append(libraryTitleBlock, libraryActions);
  const overviewContainer = element(document, "div", "lp-library-overview-host");
  libraryScreen.append(libraryHeader, overviewContainer);

  const roadmapScreen = element(document, "section", "lp-screen lp-roadmap-screen");
  roadmapScreen.setAttribute("aria-label", "Course roadmap");
  roadmapScreen.hidden = true;

  const lessonScreen = element(document, "section", "lp-screen lp-lesson-screen");
  lessonScreen.setAttribute("aria-label", "Focused lesson");
  lessonScreen.hidden = true;
  const lessonBreadcrumbHost = element(document, "div", "lp-lesson-breadcrumb-host");
  const lessonLayout = element(document, "div", "lp-lesson-layout");
  const lessonRailHost = element(document, "aside", "lp-lesson-rail");
  const lessonMain = element(document, "main", "lp-lesson-main");
  const lessonHeroHost = element(document, "div", "lp-lesson-hero-host");
  const lessonInspectorHost = element(document, "div", "lp-lesson-inspector-host");
  lessonMain.append(lessonHeroHost, lessonInspectorHost);
  lessonLayout.append(lessonRailHost, lessonMain);
  lessonScreen.append(lessonBreadcrumbHost, lessonLayout);

  const practiceScreen = element(document, "section", "lp-screen lp-practice-screen");
  practiceScreen.setAttribute("aria-label", "Practice worksheet");
  practiceScreen.hidden = true;

  root.append(libraryScreen, roadmapScreen, lessonScreen, practiceScreen);

  const architectDrawer = element(document, "aside", "lp-drawer lp-architect-drawer");
  architectDrawer.setAttribute("aria-label", "Path Architect drawer");
  architectDrawer.hidden = true;
  const architectContainer = element(document, "div", "lp-architect-drawer-body");
  architectDrawer.append(architectContainer);

  const workspaceDrawer = element(document, "aside", "lp-drawer lp-workspace-drawer");
  workspaceDrawer.setAttribute("aria-label", "Course workspace drawer");
  workspaceDrawer.hidden = true;
  const workspaceBar = element(document, "div", "lp-drawer-bar");
  workspaceBar.append(element(document, "h2", "lp-pane-title", "Course Workspace"));
  const workspaceCloseHost = element(document, "span", "lp-button-host");
  workspaceBar.append(workspaceCloseHost);
  const workspaceBody = element(document, "div", "lp-workspace-drawer-body lp-workspace-body");
  workspaceDrawer.append(workspaceBar, workspaceBody);

  root.append(architectDrawer, workspaceDrawer);

  let summaries: PathSummary[] = [];
  let path: LearningPath | null = null;
  let workspace: WorkspaceManifest | null = null;
  let practiceSets: PracticeSetSummaryView[] = [];
  let scrapeJobs: CourseScrapeJobView[] = [];
  let selectedPathId: string | null = null;
  let selectedNodeId: string | null = null;
  let selectedPracticeSetId: string | null = null;
  let nodeHistory: string[] = [];
  let screen: "library" | "roadmap" | "lesson" | "practice" = "library";
  let architectOpen = false;
  let workspaceOpen = false;
  let autoLoadedPathId: string | null = null;
  let createdPathId: string | null = null;
  let loadToken = 0;
  let worksheetToken = 0;
  let worksheet: PracticeWorksheetView | null = null;
  let worksheetLoading = false;
  let worksheetError: string | null = null;
  const solutionCache = new Map<string, PracticeProblemView>();
  const solutionLoading = new Set<string>();
  const expandedSolutions = new Set<string>();
  let disposed = false;
  let startingKind: ChildSessionKind | null = null;
  const chatStatuses = new Map<string, SessionStatus>();
  const handles: PluginWidgetHandle<unknown>[] = [];
  let roadmapHandles: PluginWidgetHandle<unknown>[] = [];
  let lessonHandles: PluginWidgetHandle<unknown>[] = [];
  let practiceHandles: PluginWidgetHandle<unknown>[] = [];

  const pane = createArchitectPane(ctx, architectContainer, signal, {
    uploadTarget: () => (path === null ? null : { path, nodeId: selectedNodeId }),
    onClose: () => {
      if (disposed || signal.aborted) return;
      architectOpen = false;
      syncChrome();
    },
  });
  const launcher = createSessionLauncher(ctx, { host: options.sessionHost });

  const inspector = createNodeInspector(ctx, lessonInspectorHost, signal, {
    openSession(chatId) {
      if (!signal.aborted && !disposed) ctx.app.openSession(chatId);
    },
    startSession(kind) {
      return startChildSession(kind);
    },
    linkExistingSession() {
      openLinkExisting();
    },
    unlinkSession(chatId) {
      return unlinkSession(chatId);
    },
    chatStatus: chatStatuses,
    selectNode(nodeId) {
      openLesson(nodeId);
    },
    followNode(nodeId) {
      followInspectorNode(nodeId);
    },
    goBack() {
      goBackNode();
    },
    updateNode(change) {
      return updateNode(change);
    },
    updateError(errorId, change) {
      return updateError(errorId, change);
    },
    decidePivot(pivotId, decision) {
      return decidePivot(pivotId, decision);
    },
    discussPivot(pivot, node) {
      return discussPivot(pivot, node);
    },
    suggestWatchpoints() {
      return suggestWatchpoints();
    },
    resolveWatchpoint(suggestionId, action) {
      return resolveWatchpoint(suggestionId, action);
    },
  });

  const workspacePane = createWorkspacePane(ctx, workspaceBody, signal, {
    saveNote(input) {
      return saveWorkspaceNote(input);
    },
    saveSource(input) {
      return saveWorkspaceSource(input);
    },
    setItemLinks(itemId, links) {
      return setWorkspaceItemLinks(itemId, links);
    },
    deleteItem(itemId) {
      return deleteWorkspaceItem(itemId);
    },
    readItem(itemId) {
      return readWorkspaceItem(itemId);
    },
    openDirectory() {
      if (!signal.aborted && !disposed && path) void openWorkspaceDirectory(path.id);
    },
    openItem(itemId) {
      if (!signal.aborted && !disposed && path) void openWorkspaceItem(path.id, itemId);
    },
  });

  const overview = createPathsOverview(ctx, overviewContainer, signal, {
    selectPath(pathId) {
      void selectPath(pathId);
    },
    tagsChanged() {
      void refreshAll();
    },
    pathsChanged() {
      void refreshAll();
    },
  });

  const live = (token: number): boolean => !disposed && !signal.aborted && token === loadToken;

  function showError(message: string | null): void {
    if (disposed || signal.aborted) return;
    hubError.textContent = message ?? "";
    hubError.hidden = message === null;
  }

  function disposeHandleList(list: PluginWidgetHandle<unknown>[]): void {
    for (const handle of list.reverse()) handle.dispose();
    list.length = 0;
  }

  function mountButton(
    handleList: PluginWidgetHandle<unknown>[],
    parent: HTMLElement,
    label: string,
    onClick: () => void,
    extra: {
      variant?: "default" | "link" | "outline" | "ghost" | "secondary" | "destructive";
      size?: "xs" | "sm";
      disabled?: boolean;
      title?: string;
    } = {},
  ): void {
    const host = element(document, "span", "lp-button-host");
    parent.append(host);
    handleList.push(
      ctx.ui.mountButton(
        host,
        {
          label,
          variant: extra.variant ?? "outline",
          size: extra.size ?? "sm",
          ...(extra.disabled === undefined ? {} : { disabled: extra.disabled }),
          ...(extra.title === undefined ? {} : { title: extra.title }),
          onClick: () => {
            if (!signal.aborted && !disposed) onClick();
          },
        },
        { signal },
      ),
    );
  }

  function mountBadge(
    handleList: PluginWidgetHandle<unknown>[],
    parent: HTMLElement,
    text: string,
    color: string,
  ): void {
    const host = element(document, "span", "lp-badge-host");
    parent.append(host);
    handleList.push(ctx.ui.mountBadge(host, { text, color }, { signal }));
  }

  function syncChrome(): void {
    if (disposed || signal.aborted) return;
    libraryScreen.hidden = screen !== "library";
    roadmapScreen.hidden = screen !== "roadmap";
    lessonScreen.hidden = screen !== "lesson";
    practiceScreen.hidden = screen !== "practice";
    architectDrawer.hidden = !architectOpen;
    workspaceDrawer.hidden = !workspaceOpen;
    root.dataset.screen = screen;
    root.classList.toggle("lp-drawer-open", architectOpen || workspaceOpen);
    workspacePane.render(path, path ? nodeById(path, selectedNodeId) : null, workspace);
  }

  function openArchitectCreate(): void {
    if (disposed || signal.aborted) return;
    architectOpen = true;
    workspaceOpen = false;
    pane.startNew();
    syncChrome();
  }

  async function openArchitectRefine(): Promise<void> {
    if (disposed || signal.aborted) return;
    architectOpen = true;
    workspaceOpen = false;
    syncChrome();
    if (path?.architectChatId) {
      if (pane.conversationId() !== path.architectChatId) await pane.load(path.architectChatId);
    } else if (!pane.conversationId()) {
      pane.startNew();
    }
    if (!disposed && !signal.aborted) syncChrome();
  }

  function openWorkspace(): void {
    if (disposed || signal.aborted || !path) return;
    workspaceOpen = true;
    architectOpen = false;
    syncChrome();
  }

  function openRoadmap(): void {
    if (disposed || signal.aborted || !path) return;
    screen = "roadmap";
    selectedPracticeSetId = null;
    renderAll();
  }

  function openLibrary(): void {
    if (disposed || signal.aborted) return;
    screen = "library";
    selectedPracticeSetId = null;
    renderAll();
  }

  function openLesson(nodeId: string): void {
    if (disposed || signal.aborted || !path || !nodeById(path, nodeId)) return;
    selectedNodeId = nodeId;
    screen = "lesson";
    selectedPracticeSetId = null;
    renderAll();
  }

  function followInspectorNode(nodeId: string): void {
    if (disposed || signal.aborted) return;
    if (selectedNodeId && selectedNodeId !== nodeId) nodeHistory.push(selectedNodeId);
    openLesson(nodeId);
  }

  function goBackNode(): void {
    if (disposed || signal.aborted || !path) return;
    while (nodeHistory.length > 0) {
      const previous = nodeHistory.pop()!;
      if (nodeById(path, previous)) {
        selectedNodeId = previous;
        screen = "lesson";
        renderAll();
        return;
      }
    }
  }

  function clearPracticeView(): void {
    worksheetToken += 1;
    worksheet = null;
    worksheetLoading = false;
    worksheetError = null;
    solutionCache.clear();
    solutionLoading.clear();
    expandedSolutions.clear();
  }

  function openPractice(setId: string): void {
    if (disposed || signal.aborted || !path) return;
    selectedPracticeSetId = setId;
    screen = "practice";
    clearPracticeView();
    worksheetLoading = true;
    renderAll();
    void loadWorksheet(setId);
  }

  async function loadWorksheet(setId: string): Promise<void> {
    if (!path) return;
    const token = ++worksheetToken;
    worksheetLoading = true;
    worksheetError = null;
    try {
      const result = await ctx.call<{ worksheet: PracticeWorksheetView }>("practice.worksheet", {
        pathId: path.id,
        setId,
      });
      if (disposed || signal.aborted || token !== worksheetToken || selectedPracticeSetId !== setId) return;
      worksheet = result.worksheet;
      worksheetError = null;
    } catch (problem) {
      if (disposed || signal.aborted || token !== worksheetToken || selectedPracticeSetId !== setId) return;
      worksheet = null;
      worksheetError = describeError(problem);
    } finally {
      if (!disposed && !signal.aborted && token === worksheetToken && selectedPracticeSetId === setId) {
        worksheetLoading = false;
        renderAll();
      }
    }
  }

  function practiceSetInModule(set: PracticeSetSummaryView, module: LearningPath["modules"][number]): boolean {
    if (set.unmapped) return false;
    const target = set.target;
    if (target.scope === "module") return target.moduleId === module.id;
    return module.nodes.some((node) => node.id === target.nodeId);
  }

  function validPracticeSessionNode(set: PracticeSetSummaryView): PathNode | null {
    if (!path || set.unmapped) return null;
    return nodeById(path, practiceNodeId(set));
  }

  function practiceMeta(set: PracticeSetSummaryView): string {
    const solved = set.counts.solved ?? 0;
    const attempted = (set.counts.attempted ?? 0) + (set.counts.needs_review ?? 0);
    const parts = [`${set.problemCount} problem${set.problemCount === 1 ? "" : "s"}`];
    if (solved > 0) parts.push(`${solved} solved`);
    if (attempted > 0) parts.push(`${attempted} active`);
    if (set.sectionLabel) parts.push(set.sectionLabel);
    return parts.join(" · ");
  }

  function courseHomeLabel(): string {
    const folder = path?.folder ?? summaries.find((entry) => entry.id === selectedPathId)?.folder ?? null;
    return folder === null ? "Unfiled" : folder.split("/")[0] ?? "Unfiled";
  }

  function focusNode(): { node: PathNode; moduleTitle: string } | null {
    if (!path) return null;
    let fallback: { node: PathNode; moduleTitle: string } | null = null;
    for (const module of path.modules) {
      for (const node of module.nodes) {
        if (node.progression === "in_progress") return { node, moduleTitle: module.title };
        if (!fallback && node.progression === "unstarted") fallback = { node, moduleTitle: module.title };
      }
    }
    return fallback;
  }

  function renderLibrary(): void {
    const count = summaries.length;
    librarySubtitle.textContent = count === 0
      ? "Create a course roadmap from a source, PDF, or goal."
      : `${count} course${count === 1 ? "" : "s"} organized by folder.`;
    overview.render(summaries, selectedPathId, scrapeJobs);
  }

  function renderRoadmap(): void {
    disposeHandleList(roadmapHandles);
    roadmapScreen.replaceChildren();
    if (!path) {
      roadmapScreen.append(element(document, "p", "lp-empty-state", "Choose a course from the library."));
      return;
    }

    const header = element(document, "header", "lp-course-header");
    const breadcrumb = element(document, "button", "lp-breadcrumb lp-breadcrumb-button", `${courseHomeLabel()} · ${path.title}`);
    breadcrumb.type = "button";
    breadcrumb.addEventListener("click", () => {
      if (!signal.aborted && !disposed) openLibrary();
    });
    const titleRow = element(document, "div", "lp-course-title-row");
    const titleBlock = element(document, "div");
    titleBlock.append(element(document, "h1", "lp-course-page-title", `${path.title} roadmap`));
    const counts = countNodes(path);
    titleBlock.append(element(
      document,
      "p",
      "lp-course-page-subtitle",
      `${counts.total} roadmap nodes · ${counts.consolidated} consolidated · ${counts.inProgress} in progress`,
    ));
    if (path.goal.trim()) titleBlock.append(element(document, "p", "lp-course-goal", path.goal));
    const actions = element(document, "div", "lp-course-actions");
    mountButton(roadmapHandles, actions, "Library", () => openLibrary(), { variant: "outline" });
    mountButton(roadmapHandles, actions, "Workspace", () => openWorkspace(), { variant: "outline", disabled: path === null });
    mountButton(roadmapHandles, actions, "Refine", () => void openArchitectRefine(), { variant: "outline" });
    mountButton(roadmapHandles, actions, "Export", () => {
      const host = actions;
      const menu = ctx.ui.openMenu(host, {
        label: "Export learning path",
        preferredSide: "down",
        items: [
          { key: "export-json", label: "Export as JSON", onSelect: () => void exportCurrentPath("json") },
          { key: "export-markdown", label: "Export as Markdown", onSelect: () => void exportCurrentPath("markdown") },
        ],
      }, { signal });
      roadmapHandles.push(menu);
    }, { variant: "outline" });
    titleRow.append(titleBlock, actions);
    header.append(breadcrumb, titleRow);
    roadmapScreen.append(header);

    const layout = element(document, "div", "lp-course-layout");
    const outline = element(document, "aside", "lp-course-outline");
    outline.setAttribute("aria-label", "Course outline");
    const outlineHead = element(document, "div", "lp-course-outline-head");
    outlineHead.append(
      element(document, "h2", undefined, path.title),
      element(document, "small", undefined, `${courseHomeLabel()} · ${path.modules.length} unit${path.modules.length === 1 ? "" : "s"}`),
    );
    outline.append(outlineHead);
    const main = element(document, "main", "lp-course-main");

    const focus = focusNode();
    if (focus) {
      const continueCard = element(document, "button", "lp-continue-card");
      continueCard.type = "button";
      const copy = element(document, "span", "lp-continue-copy");
      copy.append(
        element(document, "span", "lp-eyebrow", focus.node.progression === "in_progress" ? "Continue" : "Suggested start"),
        element(document, "strong", undefined, focus.node.title),
        element(document, "small", undefined, `${focus.moduleTitle} · ${NODE_TYPE_LABELS[focus.node.type]}`),
      );
      continueCard.append(copy, element(document, "span", "lp-primary-action-label", "Open lesson"));
      continueCard.addEventListener("click", () => {
        if (!signal.aborted && !disposed) openLesson(focus.node.id);
      });
      main.append(continueCard);
    }

    for (const module of path.modules) {
      const moduleId = `lp-module-${module.id}`;
      const outlineModule = element(document, "div", "lp-outline-module");
      const moduleButton = element(document, "button", "lp-outline-unit");
      moduleButton.type = "button";
      moduleButton.append(
        element(document, "small", undefined, `Unit ${path.modules.indexOf(module) + 1}`),
        element(document, "span", undefined, module.title),
      );
      moduleButton.addEventListener("click", () => {
        if (signal.aborted || disposed) return;
        [...roadmapScreen.querySelectorAll<HTMLElement>("[id]")].find((candidate) => candidate.id === moduleId)?.scrollIntoView({ block: "start", behavior: "smooth" });
      });
      outlineModule.append(moduleButton);
      for (const node of module.nodes) {
        const nodeButton = element(document, "button", "lp-outline-node");
        nodeButton.type = "button";
        nodeButton.append(
          element(document, "span", undefined, node.title),
          element(document, "small", undefined, PROGRESSION_LABELS[node.progression]),
        );
        nodeButton.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openLesson(node.id);
        });
        outlineModule.append(nodeButton);
      }
      outline.append(outlineModule);

      const unit = element(document, "section", "lp-unit-card");
      unit.id = moduleId;
      const unitHead = element(document, "div", "lp-unit-head");
      const unitTitleBlock = element(document, "div");
      unitTitleBlock.append(element(document, "h2", undefined, `Unit ${path.modules.indexOf(module) + 1}: ${module.title}`));
      if (module.goal?.trim()) unitTitleBlock.append(element(document, "p", "lp-muted", module.goal));
      const consolidated = module.nodes.filter((node) => node.progression === "consolidated").length;
      unitHead.append(unitTitleBlock, element(document, "span", "lp-muted", `${consolidated}/${module.nodes.length} consolidated`));
      unit.append(unitHead);

      const columns = element(document, "div", "lp-learn-practice-grid");
      const learnColumn = element(document, "div", "lp-learn-column");
      learnColumn.append(element(document, "h3", undefined, "Learn"));
      for (const node of module.nodes) {
        const selected = node.id === selectedNodeId;
        const row = element(document, "button", `lp-learn-row lp-roadmap-card${selected ? " lp-roadmap-card-selected lp-node-card-selected" : ""}`);
        row.type = "button";
        row.dataset.nodeId = node.id;
        row.dataset.nodeType = node.type;
        row.dataset.progression = node.progression;
        row.setAttribute("aria-pressed", selected ? "true" : "false");
        const copy = element(document, "span", "lp-row-copy");
        copy.append(
          element(document, "strong", undefined, node.title),
          element(document, "small", undefined, formatSourceAnchor(node.sourceAnchor)),
        );
        row.append(copy);
        const badges = element(document, "span", "lp-badge-row lp-row-badges");
        mountBadge(roadmapHandles, badges, NODE_TYPE_LABELS[node.type], NODE_TYPE_COLORS[node.type]);
        mountBadge(roadmapHandles, badges, PROGRESSION_LABELS[node.progression], PROGRESSION_COLORS[node.progression]);
        row.append(badges);
        row.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openLesson(node.id);
        });
        learnColumn.append(row);
      }

      const practiceColumn = element(document, "div", "lp-practice-column");
      practiceColumn.append(element(document, "h3", undefined, "Practice"));
      const moduleSets = practiceSets.filter((set) => practiceSetInModule(set, module));
      if (moduleSets.length === 0) {
        practiceColumn.append(element(document, "p", "lp-empty-practice", "No structured practice corpus is attached to this unit yet."));
      }
      for (const set of moduleSets) {
        const row = element(document, "button", "lp-practice-row");
        row.type = "button";
        const copy = element(document, "span", "lp-row-copy");
        const targetNode = set.target.scope === "node" ? nodeById(path, set.target.nodeId) : nodeById(path, set.target.checkpointNodeId);
        copy.append(
          element(document, "strong", undefined, set.title),
          element(document, "small", undefined, `${practiceMeta(set)}${targetNode ? ` · ${targetNode.title}` : ""}`),
        );
        row.append(copy, element(document, "span", "lp-practice-action", "Practice"));
        row.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openPractice(set.id);
        });
        practiceColumn.append(row);
      }
      columns.append(learnColumn, practiceColumn);
      unit.append(columns);
      unit.append(element(document, "div", "lp-source-foot", `Source spine: ${path.sourceSpine.mode === "canonical" ? path.sourceSpine.references.map((reference) => reference.title).join("; ") : path.sourceSpine.sources.map((source) => source.name).join("; ")}`));
      main.append(unit);
    }

    const unmapped = practiceSets.filter((set) => set.unmapped);
    if (unmapped.length > 0) {
      const section = element(document, "section", "lp-unit-card lp-unmapped-card");
      section.append(element(document, "h2", undefined, "Unmapped practice"));
      section.append(element(document, "p", "lp-muted", "These extracted sets no longer match the roadmap structure. Their progress is preserved until the Architect remaps them."));
      for (const set of unmapped) {
        const row = element(document, "button", "lp-practice-row");
        row.type = "button";
        const copy = element(document, "span", "lp-row-copy");
        copy.append(
          element(document, "strong", undefined, set.title),
          element(document, "small", undefined, practiceMeta(set)),
        );
        row.append(copy, element(document, "span", "lp-practice-action", "Open"));
        row.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openPractice(set.id);
        });
        section.append(row);
      }
      main.append(section);
    }

    layout.append(outline, main);
    roadmapScreen.append(layout);
  }

  function renderLesson(): void {
    disposeHandleList(lessonHandles);
    lessonBreadcrumbHost.replaceChildren();
    lessonRailHost.replaceChildren();
    lessonHeroHost.replaceChildren();
    const node = path ? nodeById(path, selectedNodeId) : null;
    if (!path || !node) {
      inspector.render(null, null);
      return;
    }

    const module = moduleForNode(path, node.id);
    const breadcrumb = element(document, "button", "lp-breadcrumb lp-breadcrumb-button", `${courseHomeLabel()} · ${path.title}${module ? ` · ${module.title}` : ""}`);
    breadcrumb.type = "button";
    breadcrumb.addEventListener("click", () => {
      if (!signal.aborted && !disposed) openRoadmap();
    });
    lessonBreadcrumbHost.append(breadcrumb);

    const railTitle = element(document, "div", "lp-course-outline-head");
    railTitle.append(
      element(document, "h2", undefined, path.title),
      element(document, "small", undefined, "Course outline"),
    );
    lessonRailHost.append(railTitle);
    for (const moduleItem of path.modules) {
      const group = element(document, "div", "lp-outline-module");
      group.append(element(document, "div", "lp-outline-static-unit", moduleItem.title));
      for (const candidate of moduleItem.nodes) {
        const item = element(document, "button", "lp-outline-node");
        item.type = "button";
        item.classList.toggle("lp-outline-node-active", candidate.id === node.id);
        item.append(
          element(document, "span", undefined, candidate.title),
          element(document, "small", undefined, candidate.id === node.id ? "Current" : PROGRESSION_LABELS[candidate.progression]),
        );
        item.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openLesson(candidate.id);
        });
        group.append(item);
      }
      lessonRailHost.append(group);
    }

    const hero = element(document, "section", "lp-lesson-hero");
    const heroTop = element(document, "div", "lp-lesson-hero-top");
    const heroCopy = element(document, "div");
    heroCopy.append(element(document, "h1", "lp-course-page-title", node.title));
    heroCopy.append(element(document, "p", "lp-course-page-subtitle", `${NODE_TYPE_LABELS[node.type]} node · anchored to ${formatSourceAnchor(node.sourceAnchor)}`));
    if (node.goal.trim()) heroCopy.append(element(document, "p", "lp-course-goal", node.goal));
    const heroActions = element(document, "div", "lp-course-actions");
    const teaching = node.childSessions.find((chat) => chat.kind === "teaching");
    const practice = node.childSessions.find((chat) => chat.kind === "practice");
    mountButton(lessonHandles, heroActions, teaching ? "Resume teaching" : startingKind === "teaching" ? "Starting…" : "Start teaching", () => {
      if (teaching) {
        ctx.app.openSession(teaching.chatId);
        return;
      }
      void startChildSession("teaching");
    }, { variant: "default", disabled: startingKind !== null });
    mountButton(lessonHandles, heroActions, practice ? "Resume practice" : startingKind === "practice" ? "Starting…" : "Start practice", () => {
      if (practice) {
        ctx.app.openSession(practice.chatId);
        return;
      }
      void startChildSession("practice");
    }, { variant: "outline", disabled: startingKind !== null });
    mountButton(lessonHandles, heroActions, "Workspace", () => openWorkspace(), { variant: "outline" });
    heroTop.append(heroCopy, heroActions);
    hero.append(heroTop);

    const nodeSets = practiceSets.filter((set) => !set.unmapped && practiceNodeId(set) === node.id);
    if (nodeSets.length > 0) {
      const setsRow = element(document, "div", "lp-lesson-practice-strip");
      setsRow.append(element(document, "span", "lp-eyebrow", "Structured practice"));
      for (const set of nodeSets) {
        const chip = element(document, "button", "lp-practice-chip");
        chip.type = "button";
        chip.textContent = `${set.title} · ${set.problemCount} problems`;
        chip.addEventListener("click", () => {
          if (!signal.aborted && !disposed) openPractice(set.id);
        });
        setsRow.append(chip);
      }
      hero.append(setsRow);
    }
    lessonHeroHost.append(hero);

    let previousNode: { id: string; title: string } | null = null;
    for (let index = nodeHistory.length - 1; index >= 0; index -= 1) {
      const candidate = nodeById(path, nodeHistory[index]!);
      if (candidate) {
        previousNode = { id: candidate.id, title: candidate.title };
        break;
      }
    }
    inspector.render(path, node, { previousNode, startingKind });
  }

  async function updatePracticeState(problem: PracticeProblemView, state: PracticeState): Promise<void> {
    if (!path || !worksheet) return;
    try {
      await ctx.call("practice.updateProblem", {
        pathId: path.id,
        setId: worksheet.set.id,
        problemId: problem.id,
        state,
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await loadWorksheet(worksheet.set.id);
      await refreshPractice(loadToken, path.id);
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not update the problem state: ${describeError(problem)}`);
    }
  }

  async function loadSolution(problemId: string): Promise<void> {
    if (!path || !worksheet || solutionLoading.has(problemId)) return;
    solutionLoading.add(problemId);
    renderAll();
    try {
      const result = await ctx.call<{ problem: PracticeProblemView }>("practice.readProblem", {
        pathId: path.id,
        setId: worksheet.set.id,
        problemId,
        includeSolution: true,
      });
      if (disposed || signal.aborted) return;
      solutionCache.set(problemId, result.problem);
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not read the solution: ${describeError(problem)}`);
    } finally {
      solutionLoading.delete(problemId);
      if (!disposed && !signal.aborted) renderAll();
    }
  }

  function renderPractice(): void {
    disposeHandleList(practiceHandles);
    practiceScreen.replaceChildren();
    if (!path) {
      practiceScreen.append(element(document, "p", "lp-empty-state", "Choose a course before opening practice."));
      return;
    }
    const setSummary = worksheet?.set ?? practiceSets.find((set) => set.id === selectedPracticeSetId) ?? null;
    const header = element(document, "header", "lp-course-header lp-practice-header");
    const breadcrumb = element(document, "button", "lp-breadcrumb lp-breadcrumb-button", `${courseHomeLabel()} · ${path.title} · Practice`);
    breadcrumb.type = "button";
    breadcrumb.addEventListener("click", () => {
      if (!signal.aborted && !disposed) openRoadmap();
    });
    const titleRow = element(document, "div", "lp-course-title-row");
    const titleBlock = element(document, "div");
    titleBlock.append(element(document, "h1", "lp-course-page-title", setSummary?.title ?? "Practice worksheet"));
    titleBlock.append(element(document, "p", "lp-course-page-subtitle", setSummary ? practiceMeta(setSummary) : "Loading extracted course problems…"));
    const actions = element(document, "div", "lp-course-actions");
    mountButton(practiceHandles, actions, "Back to roadmap", () => openRoadmap(), { variant: "outline" });
    if (setSummary) {
      const sessionNode = validPracticeSessionNode(setSummary);
      mountButton(practiceHandles, actions, startingKind === "practice" ? "Starting tutor…" : "Practice this set with tutor", () => {
        if (!sessionNode) return;
        void startChildSession("practice", sessionNode.id, { setId: setSummary.id });
      }, { variant: "default", disabled: startingKind !== null || sessionNode === null });
    }
    titleRow.append(titleBlock, actions);
    header.append(breadcrumb, titleRow);
    practiceScreen.append(header);

    if (worksheetLoading) {
      practiceScreen.append(element(document, "p", "lp-empty-state", "Loading practice problems…"));
      return;
    }
    if (worksheetError !== null) {
      const box = element(document, "div", "lp-empty-state");
      box.append(element(document, "p", undefined, `Could not load this practice set: ${worksheetError}`));
      mountButton(practiceHandles, box, "Retry", () => {
        if (selectedPracticeSetId) void loadWorksheet(selectedPracticeSetId);
      }, { variant: "outline" });
      practiceScreen.append(box);
      return;
    }
    if (!worksheet) {
      practiceScreen.append(element(document, "p", "lp-empty-state", "Choose a practice set from the course roadmap."));
      return;
    }

    const progress = element(document, "div", "lp-practice-progress");
    for (const state of ["unattempted", "attempted", "solved", "needs_review"] as const) {
      const count = worksheet.set.counts[state] ?? 0;
      const tile = element(document, "div", "lp-practice-progress-tile");
      tile.append(
        element(document, "span", "lp-eyebrow", practiceStateLabel(state)),
        element(document, "strong", undefined, String(count)),
      );
      progress.append(tile);
    }
    practiceScreen.append(progress);

    const list = element(document, "div", "lp-worksheet");
    for (const [index, problem] of worksheet.problems.entries()) {
      const card = element(document, "article", "lp-problem-card");
      const head = element(document, "div", "lp-problem-head");
      const title = element(document, "div", "lp-problem-title");
      title.append(
        element(document, "span", "lp-problem-number", String(index + 1)),
        element(document, "h2", undefined, problem.label),
      );
      const badges = element(document, "span", "lp-badge-row");
      mountBadge(practiceHandles, badges, practiceStateLabel(problem.state), practiceStateColor(problem.state));
      title.append(badges);
      const controls = element(document, "div", "lp-problem-controls");
      const stateLabel = element(document, "label", "lp-problem-state-label");
      stateLabel.append(element(document, "span", "lp-field-label", "State"));
      const select = element(document, "select", "lp-select lp-problem-state");
      select.setAttribute("aria-label", `State for ${problem.label}`);
      for (const state of ["unattempted", "attempted", "solved", "needs_review"] as const) {
        const option = element(document, "option", undefined, practiceStateLabel(state));
        option.value = state;
        if (state === problem.state) option.selected = true;
        select.append(option);
      }
      select.addEventListener("change", () => {
        if (signal.aborted || disposed) return;
        void updatePracticeState(problem, select.value as PracticeState);
      });
      stateLabel.append(select);
      controls.append(stateLabel);
      head.append(title, controls);
      card.append(head);

      if (problem.stateNote) card.append(element(document, "p", "lp-problem-note", problem.stateNote));
      const promptHost = element(document, "div", "lp-problem-markdown");
      card.append(promptHost);
      practiceHandles.push(ctx.ui.mountMarkdown(promptHost, { text: problem.promptMarkdown }, { signal }));

      for (const asset of problem.assets) {
        const row = element(document, "div", "lp-practice-asset");
        row.append(element(
          document,
          "span",
          undefined,
          `${asset.name} · ${asset.reason === "large" ? "too large to inline" : "unsupported asset"}${asset.byteSize > 0 ? ` · ${bytesLabel(asset.byteSize)}` : ""}`,
        ));
        mountButton(practiceHandles, row, "Open file", () => {
          if (!path || !worksheet) return;
          void ctx.call("practice.openAsset", {
            pathId: path.id,
            setId: worksheet.set.id,
            problemId: problem.id,
            assetPath: asset.path,
          }).catch((problem) => {
            if (!disposed && !signal.aborted) showError(`Could not open the asset: ${describeError(problem)}`);
          });
        }, { variant: "outline", size: "xs" });
        card.append(row);
      }

      const actions = element(document, "div", "lp-problem-actions");
      if (problem.hasSolution) {
        const expanded = expandedSolutions.has(problem.id);
        mountButton(practiceHandles, actions, expanded ? "Hide solution" : solutionLoading.has(problem.id) ? "Loading solution…" : "Show solution", () => {
          if (expandedSolutions.has(problem.id)) {
            expandedSolutions.delete(problem.id);
            renderAll();
            return;
          }
          expandedSolutions.add(problem.id);
          if (!solutionCache.has(problem.id)) void loadSolution(problem.id);
          else renderAll();
        }, { variant: "outline", size: "sm", disabled: solutionLoading.has(problem.id) });
      }
      const sessionNode = validPracticeSessionNode(worksheet.set);
      mountButton(practiceHandles, actions, "Get help on this problem", () => {
        if (!sessionNode) return;
        void startChildSession("practice", sessionNode.id, { setId: worksheet!.set.id, problemId: problem.id });
      }, { variant: "ghost", size: "sm", disabled: startingKind !== null || sessionNode === null });
      card.append(actions);

      if (expandedSolutions.has(problem.id)) {
        const solution = solutionCache.get(problem.id);
        const solutionBox = element(document, "div", "lp-solution-box");
        solutionBox.append(element(document, "h3", undefined, "Solution"));
        if (solutionLoading.has(problem.id)) {
          solutionBox.append(element(document, "p", "lp-muted", "Loading solution…"));
        } else if (solution?.solutionMarkdown) {
          const solutionHost = element(document, "div", "lp-problem-markdown");
          solutionBox.append(solutionHost);
          practiceHandles.push(ctx.ui.mountMarkdown(solutionHost, { text: solution.solutionMarkdown }, { signal }));
        } else {
          solutionBox.append(element(document, "p", "lp-muted", "No solution text is available for this problem."));
        }
        card.append(solutionBox);
      }
      list.append(card);
    }
    practiceScreen.append(list);
  }

  function renderAll(): void {
    if (disposed || signal.aborted) return;
    renderLibrary();
    renderRoadmap();
    renderLesson();
    renderPractice();
    syncChrome();
  }

  async function refreshWorkspace(token: number, pathId: string): Promise<void> {
    try {
      const result = await ctx.call<{ workspace: WorkspaceManifest | null }>("workspace.resync", { pathId });
      if (!live(token)) return;
      workspace = result.workspace;
    } catch {
      if (live(token)) workspace = null;
    }
  }

  async function refreshChatStatuses(token: number, pathId: string): Promise<void> {
    try {
      const result = await ctx.call<{ sessions: readonly SessionStatus[] }>("sessions.status", { pathId });
      if (!live(token)) return;
      chatStatuses.clear();
      for (const session of result.sessions ?? []) chatStatuses.set(session.chatId, session);
    } catch {
      if (live(token)) chatStatuses.clear();
    }
  }

  async function refreshPractice(token: number, pathId: string): Promise<void> {
    try {
      const result = await ctx.call<{ sets: readonly PracticeSetSummaryView[] }>("practice.list", { pathId });
      if (!live(token)) return;
      practiceSets = [...(result.sets ?? [])];
    } catch {
      if (live(token)) practiceSets = [];
    }
  }

  async function refreshScrapes(token: number): Promise<void> {
    try {
      const result = await ctx.call<{ scrapes: readonly CourseScrapeJobView[] }>("scrapes.list", {});
      if (!live(token)) return;
      scrapeJobs = [...(result.scrapes ?? [])];
    } catch {
      if (live(token)) scrapeJobs = [];
    }
  }

  async function refreshAll(): Promise<void> {
    if (disposed || signal.aborted) return;
    const token = ++loadToken;
    const target = consumePathHubTarget();
    if (target) {
      selectedPathId = target.pathId;
      selectedNodeId = target.nodeId;
      screen = "lesson";
    }
    try {
      const listed = await ctx.call<PathsListResult>("paths.list");
      if (!live(token)) return;
      summaries = [...(listed.paths ?? [])];
      if (createdPathId) {
        const created = summaries.find((entry) => entry.id === createdPathId);
        createdPathId = null;
        if (created?.architectChatId && created.architectChatId === pane.conversationId()) {
          selectedPathId = created.id;
          selectedNodeId = null;
          screen = "roadmap";
        }
      }
      if (selectedPathId && !summaries.some((entry) => entry.id === selectedPathId)) {
        selectedPathId = null;
        selectedNodeId = null;
        screen = "library";
      }
      let loaded: LearningPath | null = null;
      if (selectedPathId) {
        const result = await ctx.call<PathResult>("paths.get", { id: selectedPathId });
        if (!live(token)) return;
        loaded = result.path;
      }
      path = loaded;
      const scrapesPending = refreshScrapes(token);
      if (path) {
        await Promise.all([
          refreshChatStatuses(token, path.id),
          refreshWorkspace(token, path.id),
          refreshPractice(token, path.id),
          scrapesPending,
        ]);
        if (!live(token)) return;
      } else {
        await scrapesPending;
        if (!live(token)) return;
        chatStatuses.clear();
        workspace = null;
        practiceSets = [];
      }
      if (path && selectedNodeId && !nodeById(path, selectedNodeId)) {
        selectedNodeId = null;
        if (screen === "lesson") screen = "roadmap";
      }
      showError(null);
      renderAll();

      const paneChat = pane.conversationId();
      const paneClaimed = paneChat === null || summaries.some((entry) => entry.architectChatId === paneChat);
      if (path?.architectChatId && paneClaimed && !pane.isNewDraft() && path.id !== autoLoadedPathId) {
        autoLoadedPathId = path.id;
        if (paneChat !== path.architectChatId) await pane.load(path.architectChatId);
      }
    } catch (problem) {
      if (!live(token)) return;
      showError(`Could not load learning paths: ${describeError(problem)}`);
    }
  }

  async function selectPath(pathId: string): Promise<void> {
    if (disposed || signal.aborted) return;
    selectedPathId = pathId;
    selectedNodeId = null;
    selectedPracticeSetId = null;
    nodeHistory = [];
    screen = "roadmap";
    clearPracticeView();
    await refreshAll();
    if (path?.id === pathId && path.architectChatId && pane.isNewDraft()) {
      autoLoadedPathId = path.id;
      await pane.load(path.architectChatId);
    }
  }

  async function updateNode(change: NodeInspectorChange): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<PathResult & { path: LearningPath }>("paths.updateNode", {
        pathId: path.id,
        nodeId: selectedNodeId,
        ...change,
      });
      if (disposed || signal.aborted) return;
      path = result.path;
      showError(null);
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not save the node change: ${describeError(problem)}`);
    }
  }

  async function updateError(errorId: string, change: ErrorLedgerChange): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<PathResult & { path: LearningPath }>("errors.update", {
        pathId: path.id,
        nodeId: selectedNodeId,
        errorId,
        ...change,
      });
      if (disposed || signal.aborted) return;
      path = result.path;
      showError(null);
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not update the error ledger: ${describeError(problem)}`);
    }
  }

  async function decidePivot(pivotId: string, decision: PivotDecision): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<{ path: LearningPath; insertedNode: PathNode | null }>("pivots.resolve", {
        pathId: path.id,
        nodeId: selectedNodeId,
        pivotId,
        action: decision,
      });
      if (disposed || signal.aborted) return;
      path = result.path;
      if (decision === "accept" && result.insertedNode) {
        selectedNodeId = result.insertedNode.id;
        screen = "lesson";
      }
      showError(null);
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not ${decision} the pivot: ${describeError(problem)}`);
    }
  }

  async function discussPivot(pivot: PivotSuggestion, node: PathNode): Promise<void> {
    if (disposed || signal.aborted) return;
    architectOpen = true;
    workspaceOpen = false;
    syncChrome();
    if (path?.architectChatId && pane.conversationId() !== path.architectChatId) {
      await pane.load(path.architectChatId);
      if (disposed || signal.aborted) return;
    }
    await pane.discuss(pivotDiscussionPrompt(pivot, node));
  }

  async function suggestWatchpoints(): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<{
        path: LearningPath;
        suggestions: readonly { id: string }[];
        changed: boolean;
        message?: string;
      }>("path.suggestWatchpoints", { pathId: path.id, nodeId: selectedNodeId });
      if (disposed || signal.aborted) return;
      path = result.path;
      showError(result.changed ? null : (result.message ?? "No new suggestions found."));
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not suggest watchpoints: ${describeError(problem)}`);
    }
  }

  async function resolveWatchpoint(suggestionId: string, action: "accept" | "dismiss"): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<{ path: LearningPath; changed: boolean }>(
        "path.resolveWatchpoint",
        { pathId: path.id, nodeId: selectedNodeId, suggestionId, action },
      );
      if (disposed || signal.aborted) return;
      path = result.path;
      showError(null);
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not ${action} the suggestion: ${describeError(problem)}`);
    }
  }

  async function startChildSession(
    kind: ChildSessionKind,
    nodeId: string | null = selectedNodeId,
    practiceFocus?: { readonly setId: string; readonly problemId?: string },
  ): Promise<void> {
    if (disposed || signal.aborted || startingKind !== null || !path || !nodeId) return;
    startingKind = kind;
    renderAll();
    try {
      await launcher.start({
        pathId: path.id,
        nodeId,
        kind,
        ...(practiceFocus === undefined ? {} : { practiceFocus }),
      });
      if (disposed || signal.aborted) return;
      await refreshAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not start the ${kind} chat: ${describeError(problem)}`);
    } finally {
      startingKind = null;
      if (!disposed && !signal.aborted) renderAll();
    }
  }

  function openLinkExisting(): void {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    const node = nodeById(path, selectedNodeId);
    if (!node) return;
    openLinkExistingSessionDialog(ctx, {
      launcher,
      pathId: path.id,
      nodeId: node.id,
      nodeTitle: node.title,
      signal,
      onLinked() {
        void refreshAll();
      },
    });
  }

  async function unlinkSession(chatId: string): Promise<void> {
    if (disposed || signal.aborted || !path || !selectedNodeId) return;
    try {
      const result = await ctx.call<{ path: LearningPath }>("sessions.unlink", {
        pathId: path.id,
        nodeId: selectedNodeId,
        chatId,
      });
      if (disposed || signal.aborted) return;
      path = result.path;
      await refreshChatStatuses(loadToken, path.id);
      showError(null);
      renderAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not unlink the chat: ${describeError(problem)}`);
    }
  }

  async function saveWorkspaceNote(input: AddNoteInput): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call("workspace.saveNote", {
        pathId: path.id,
        title: input.title,
        markdown: input.markdown,
        links: [...input.links],
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not save the note: ${describeError(problem)}`);
    }
  }

  async function saveWorkspaceSource(input: AddSourceInput): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call("workspace.saveSource", {
        pathId: path.id,
        name: input.name,
        markdown: input.markdown,
        links: [...input.links],
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not file the document: ${describeError(problem)}`);
    }
  }

  async function setWorkspaceItemLinks(itemId: string, links: readonly WorkspaceItemLink[]): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call("workspace.updateItemMeta", {
        pathId: path.id,
        itemId,
        links: [...links],
      });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not save the links: ${describeError(problem)}`);
    }
  }

  async function readWorkspaceItem(itemId: string): Promise<string | null> {
    if (disposed || signal.aborted || !path) throw new Error("The path is not available.");
    const result = await ctx.call<{ content: string | null }>("workspace.readItem", {
      pathId: path.id,
      itemId,
    });
    return result.content ?? null;
  }

  async function openWorkspaceDirectory(pathId: string): Promise<void> {
    try {
      await ctx.call("workspace.openDirectory", { pathId });
      if (!disposed && !signal.aborted) showError(null);
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not open the workspace folder: ${describeError(problem)}`);
    }
  }

  async function openWorkspaceItem(pathId: string, itemId: string): Promise<void> {
    try {
      await ctx.call("workspace.openItem", { pathId, itemId });
      if (!disposed && !signal.aborted) showError(null);
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not open the item in an editor: ${describeError(problem)}`);
    }
  }

  async function deleteWorkspaceItem(itemId: string): Promise<void> {
    if (disposed || signal.aborted || !path) return;
    try {
      await ctx.call("workspace.deleteItem", { pathId: path.id, itemId });
      if (disposed || signal.aborted) return;
      showError(null);
      await refreshAll();
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not delete the item: ${describeError(problem)}`);
    }
  }

  async function exportCurrentPath(format: ExportFormat): Promise<void> {
    if (disposed || signal.aborted || path === null) return;
    try {
      const exported = await ctx.call<ExportedLearningPath>("paths.export", { pathId: path.id, format });
      if (disposed || signal.aborted) return;
      (options.onExport ?? ((item) => triggerBrowserDownload(document, item)))(exported);
      showError(null);
    } catch (problem) {
      if (!disposed && !signal.aborted) showError(`Could not export the learning path: ${describeError(problem)}`);
    }
  }

  handles.push(
    ctx.ui.mountButton(
      libraryCreateHost,
      { label: "Create a Path", variant: "default", size: "sm", onClick: () => openArchitectCreate() },
      { signal },
    ),
  );

  handles.push(
    ctx.ui.mountButton(
      workspaceCloseHost,
      {
        label: "Close workspace",
        variant: "ghost",
        size: "xs",
        onClick: () => {
          if (!signal.aborted && !disposed) {
            workspaceOpen = false;
            syncChrome();
          }
        },
      },
      { signal },
    ),
  );

  const offNotification = ctx.onNotification((event) => {
    if (signal.aborted || disposed) return;
    if (event.topic === EVENT_PATHS_CHANGED) {
      const data = event.data as { id?: unknown; created?: unknown } | undefined;
      if (data?.created === true && typeof data.id === "string") createdPathId = data.id;
      void refreshAll();
      return;
    }
    if (event.topic === EVENT_WORKSPACE_CHANGED) {
      void refreshAll();
      return;
    }
    if (event.topic === EVENT_PRACTICE_CHANGED) {
      if (!path) return;
      void (async () => {
        await refreshPractice(loadToken, path.id);
        if (!disposed && !signal.aborted) renderAll();
        if (screen === "practice" && selectedPracticeSetId) void loadWorksheet(selectedPracticeSetId);
      })();
      return;
    }
    if (event.topic === EVENT_SCRAPES_CHANGED) {
      void pane.refreshScrapes();
      void (async () => {
        await refreshScrapes(loadToken);
        if (!disposed && !signal.aborted) renderAll();
      })();
      return;
    }
    if (event.topic === EVENT_ARCHITECT_CHANGED) {
      const data = event.data as { id?: unknown; messageCount?: unknown } | undefined;
      const id = typeof data?.id === "string" ? data.id : null;
      const messageCount = typeof data?.messageCount === "number" ? data.messageCount : undefined;
      if (id && id === pane.conversationId()) void pane.refresh(id, messageCount);
    }
  });

  const offNavigation = subscribePathHubTarget((target) => {
    if (signal.aborted || disposed) return;
    consumePathHubTarget();
    selectedPathId = target.pathId;
    selectedNodeId = target.nodeId;
    nodeHistory = [];
    screen = "lesson";
    void refreshAll();
  });

  const offResync = ctx.onResync(() => {
    if (signal.aborted || disposed) return;
    void refreshAll();
    const id = pane.conversationId();
    if (id) void pane.load(id);
  });

  const onAbort = (): void => {
    if (disposed) return;
    disposed = true;
    loadToken += 1;
    worksheetToken += 1;
    offNotification();
    offNavigation();
    offResync();
    disposeHandleList(handles);
    disposeHandleList(roadmapHandles);
    disposeHandleList(lessonHandles);
    disposeHandleList(practiceHandles);
    inspector.dispose();
    workspacePane.dispose();
    overview.dispose();
    pane.dispose();
    root.remove();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  void refreshAll();

  return () => {
    signal.removeEventListener("abort", onAbort);
    onAbort();
  };
}

/** Exported for the inspector and tests: every artifact the UI can persist. */
export const PATH_HUB_ARTIFACTS: readonly ArtifactType[] = ARTIFACT_TYPES;

/** Exported for tests and future slices: the three ungated progression states. */
export const PATH_HUB_PROGRESSIONS: readonly ProgressionState[] = PROGRESSION_STATES;

/** Human-readable artifact label (kept beside the tree so both panes agree). */
export function describeArtifact(type: ArtifactType): string {
  return `${artifactLabel(type)}: ${artifactCatalogEntry(type).justification}`;
}

/** The framework's first recommendation for a node type, for inline hints. */
export function firstRecommendedArtifact(node: PathNode): ArtifactType {
  return recommendedArtifactsFor(node.type)[0] ?? "none";
}
