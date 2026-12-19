/** Architect Chat surface for the Path Hub.
 *
 * The pane owns conversation state, not persistence: every command goes through
 * the plugin backend (`architect.*`, `sources.save`) and the view feeds
 * authoritative snapshots back in after notifications or `onResync`.
 *
 * Host controls used here:
 * - `ctx.ui.mountStandardComposer` for the model/thinking/composer/dictation set;
 * - `ctx.ui.mountMarkdown` for every assistant turn;
 * - `ctx.ui.mountButton` for the PDF/UTF-8 upload trigger.
 * All handles are scoped to the per-mount `AbortSignal` and disposed on unmount.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ArchitectProgress, CourseScrapeJobView } from "../topics.ts";
import type { LearningPath } from "../domain.ts";
import type {
  PluginAgentSnapshot,
  PluginFrontendContext,
  PluginModelValue,
  PluginStandardComposerProps,
  PluginWidgetHandle,
} from "learnharness-plugin-api";
import { buildNodePicker, DOCUMENT_LINK_REL, UPLOAD_ACCEPT_TYPES } from "./workspace-pane.ts";

export interface ArchitectPane {
  readonly element: HTMLElement;
  /** Open a fresh draft so the learner can choose a model before the first send. */
  startNew(): void;
  /** Re-read one conversation snapshot after a notification or resync. */
  load(conversationId: string): Promise<void>;
  /** Apply a change notification: when the committed history is unchanged
   * (`messageCount` matches), read only live progress; otherwise reload. */
  refresh(conversationId: string, messageCount?: number): Promise<void>;
  /** Re-read scrape jobs associated with the open conversation. */
  refreshScrapes(): Promise<void>;
  /** Adopt an already authoritative snapshot (from `architect.create/send/get`). */
  setConversation(snapshot: PluginAgentSnapshot | null): void;
  /** Open a conversation if needed, then send a plugin-authored prompt. */
  discuss(text: string): Promise<void>;
  conversationId(): string | null;
  /** Whether the user has explicitly opened a fresh unsent draft. */
  isNewDraft(): boolean;
  /** Convert and store one uploaded PDF/UTF-8 document (sources flow). */
  uploadFile(file: File): Promise<void>;
  /** Update whether the pane's close button is shown (e.g. hidden on empty hub). */
  setClosable?(closable: boolean): void;
  dispose(): void;
}

/** Where a workspace upload files: the hub's selected path and node. */
export interface ArchitectUploadTarget {
  readonly path: LearningPath;
  readonly nodeId: string | null;
}

export interface ArchitectPaneOptions {
  /** The hub's currently selected path and node, or null while none is
   * selected. A workspace upload files into the path's workspace, linked
   * `grounds` to the picked nodes; without a target the option is declined
   * with a status message instead of being silently disabled. */
  readonly uploadTarget?: () => ArchitectUploadTarget | null;
  /** Optional close handler for the pane's header close button. */
  readonly onClose?: () => void;
}

interface TextPart {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly thinking?: unknown;
  readonly name?: unknown;
}

function requestId(): string {
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return typeof error === "string" && error.trim() ? error : "Unexpected error.";
}

function elapsedLabel(job: CourseScrapeJobView): string {
  const start = Date.parse(job.startedAt ?? job.createdAt);
  const end = job.completedAt === undefined ? Date.now() : Date.parse(job.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "elapsed unknown";
  const seconds = Math.floor((end - start) / 1000);
  if (seconds < 60) return `${seconds}s elapsed`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s elapsed`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m elapsed`;
}

function scrapeStateLabel(job: CourseScrapeJobView): string {
  if (job.status === "queued") return "queued";
  if (job.status === "running") return "scraping";
  if (job.status === "succeeded") return "completed";
  if (job.status === "failed") return "failed";
  return "cancelled";
}

function scrapeStatsLabel(job: CourseScrapeJobView): string {
  const stats = job.stats;
  if (!stats) return `${job.iterations} OpenCode iteration${job.iterations === 1 ? "" : "s"}`;
  const parts = [`${job.iterations} iteration${job.iterations === 1 ? "" : "s"}`];
  if (typeof stats.pagesFetched === "number") parts.push(`${stats.pagesFetched} pages`);
  if (typeof stats.filesFetched === "number") parts.push(`${stats.filesFetched} files`);
  if (typeof stats.externalFetched === "number") parts.push(`${stats.externalFetched} external`);
  if (typeof stats.assetsDownloaded === "number") parts.push(`${stats.assetsDownloaded} assets`);
  return parts.join(" · ");
}

function messageText(message: unknown): string | null {
  if (message === null || typeof message !== "object") return null;
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "user" && record.role !== "assistant") return null;
  const content = record.content;
  if (typeof content === "string") return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((part): part is TextPart => part !== null && typeof part === "object")
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
  return text || null;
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

export function createArchitectPane(
  ctx: PluginFrontendContext,
  container: HTMLElement,
  signal: AbortSignal,
  options: ArchitectPaneOptions = {},
): ArchitectPane {
  const document = container.ownerDocument;
  const root = element(document, "section", "lp-architect");
  root.setAttribute("aria-label", "Path Architect");

  const headingRow = element(document, "div", "lp-pane-heading");
  const headingTitleGroup = element(document, "div", "lp-pane-heading-main");
  headingTitleGroup.append(element(document, "h2", "lp-pane-title", "Path Architect"));
  const status = element(document, "p", "lp-architect-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  headingTitleGroup.append(status);
  headingRow.append(headingTitleGroup);
  const closeHost = element(document, "span", "lp-button-host");
  closeHost.hidden = !options.onClose;
  headingRow.append(closeHost);
  root.append(headingRow);

  const scrapeStrip = element(document, "div", "lp-scrape-strip");
  scrapeStrip.hidden = true;
  root.append(scrapeStrip);

  const log = element(document, "div", "lp-chat-log");
  log.setAttribute("aria-label", "Architect conversation");
  // Committed history is re-rendered only when it changes; the streamed partial
  // lives in its own section so progress ticks never remount the whole log.
  const history = element(document, "div", "lp-chat-history");
  const live = element(document, "div", "lp-chat-live");
  const emptyChat = element(document, "p", "lp-empty-chat",
    "Describe your goal and background. A source is optional; you can also upload a PDF or text. The Architect will propose a path.");
  log.append(history, live, emptyChat);
  root.append(log);

  const uploadRow = element(document, "div", "lp-upload-row");
  const uploadHost = element(document, "span", "lp-button-host");
  uploadRow.append(uploadHost);
  const workspaceUploadHost = element(document, "span", "lp-button-host");
  uploadRow.append(workspaceUploadHost);
  const uploadStatus = element(document, "p", "lp-upload-status");
  uploadStatus.setAttribute("role", "status");
  uploadStatus.setAttribute("aria-live", "polite");
  uploadRow.append(uploadStatus);
  const fileInput = element(document, "input", "lp-file-input");
  fileInput.type = "file";
  fileInput.accept = UPLOAD_ACCEPT_TYPES;
  fileInput.hidden = true;
  fileInput.setAttribute("aria-label", "Upload a PDF or UTF-8 text source");
  uploadRow.append(fileInput);
  root.append(uploadRow);

  const modelHint = element(document, "p", "lp-model-hint");
  root.append(modelHint);
  const composerHost = element(document, "div", "lp-composer-host");
  root.append(composerHost);
  container.append(root);

  let conversation: PluginAgentSnapshot | null = null;
  let draft = "";
  let model: PluginModelValue | undefined;
  let thinking: ThinkingLevel | undefined;
  let sending = false;
  let creating = false;
  let uploading = false;
  let error: string | null = null;
  let historyHandles: PluginWidgetHandle<unknown>[] = [];
  let liveHandles: PluginWidgetHandle<unknown>[] = [];
  let renderedHistoryKey: string | null = null;
  let historyTurns = 0;
  let scrapeJobs: CourseScrapeJobView[] = [];
  let scrapeHandles: PluginWidgetHandle<unknown>[] = [];
  let scrapeLoadVersion = 0;
  let scrapeError: string | null = null;
  let disposed = false;
  let loadVersion = 0;
  let newDraft = false;
  /** Which affordance opened the native file picker: sources (the default
   * corpus flow) or the workspace filing flow. */
  let uploadMode: "sources" | "workspace" = "sources";

  const closeButton = options.onClose
    ? ctx.ui.mountButton(
        closeHost,
        {
          label: "Close Architect",
          title: "Hide the Path Architect pane",
          variant: "ghost",
          size: "xs",
          onClick: () => {
            if (!signal.aborted && !disposed) options.onClose?.();
          },
        },
        { signal },
      )
    : null;
  const uploadButton = ctx.ui.mountButton(
    uploadHost,
    {
      label: "Upload PDF or text",
      variant: "outline",
      size: "sm",
      onClick: () => {
        if (!signal.aborted && !disposed && !uploading) {
          uploadMode = "sources";
          fileInput.click();
        }
      },
    },
    { signal },
  );
  const workspaceUploadButton = ctx.ui.mountButton(
    workspaceUploadHost,
    {
      label: "Add to workspace",
      variant: "outline",
      size: "sm",
      title: "Convert a PDF or text document and file it in the selected path's workspace, linked to a node",
      onClick: () => {
        if (!signal.aborted && !disposed && !uploading) {
          uploadMode = "workspace";
          fileInput.click();
        }
      },
    },
    { signal },
  );

  const busy = (): boolean => creating || sending || conversation?.status === "running";

  const composerProps = (): PluginStandardComposerProps => ({
    composer: {
      value: draft,
      onChange: (value) => {
        if (signal.aborted || disposed) return;
        draft = value;
        updateComposer();
      },
      onSend: () => {
        void send();
      },
      onStop: () => {
        void stop();
      },
      busy: busy(),
      canSend: draft.trim().length > 0,
      placeholder: conversation
        ? "Refine the path, or ask what to study next…"
        : "Describe your goal and background (source optional)…",
    },
    model: {
      value: model,
      disabled: busy() || conversation !== null,
      onChange: (value) => {
        if (signal.aborted || disposed || conversation) return;
        model = value;
        thinking = undefined; // a different model may not support the previous level
        updateComposer();
      },
    },
    thinking: {
      model,
      value: thinking,
      disabled: busy() || conversation !== null || model === undefined,
      onChange: (value) => {
        if (signal.aborted || disposed || conversation) return;
        thinking = value;
        updateComposer();
      },
    },
    dictation: {
      disabled: busy(),
      onTranscript: (text) => {
        if (signal.aborted || disposed) return;
        draft = draft.length === 0 ? text : `${draft} ${text}`;
        updateComposer();
      },
    },
  });

  let composerHandle: PluginWidgetHandle<PluginStandardComposerProps> | null = null;

  function updateComposer(): void {
    if (disposed || signal.aborted) return;
    modelHint.textContent = conversation
      ? "All Architect conversations share one model. Choosing a different model in Create a Path switches it for every conversation's later messages."
      : model
        ? `New Architect conversation: ${model.provider}:${model.id}${thinking ? ` · ${thinking} thinking` : ""}.`
        : "Choose an Architect model below, or use the configured default (host strong slot or plugin override). The choice applies when you send your first message.";
    composerHandle?.update(composerProps());
  }

  function renderStatus(): void {
    if (disposed || signal.aborted) return;
    status.className = "lp-architect-status";
    if (error) {
      status.textContent = error;
      status.classList.add("lp-status-error");
      return;
    }
    if (creating || sending || conversation?.status === "running") {
      status.textContent = creating ? "Starting Architect…" : "Architect is thinking…";
      status.classList.add("lp-status-busy");
      return;
    }
    if (conversation?.status === "error") {
      status.textContent = conversation.error ?? "The Architect stopped with an error.";
      status.classList.add("lp-status-error");
      return;
    }
    if (conversation?.status === "waiting") {
      status.textContent = "The Architect is waiting for your input.";
      return;
    }
    if (conversation?.status === "interrupted") {
      status.textContent = "Stopped. Continue when you are ready.";
      return;
    }
    status.textContent = conversation
      ? "Ready. Ask for a new path or refine the current one."
      : "Start a conversation to create a path.";
  }

  function disposeHandles(handles: PluginWidgetHandle<unknown>[]): void {
    for (const handle of handles.reverse()) handle.dispose();
  }

  function visibleScrapeJobs(): CourseScrapeJobView[] {
    const active = scrapeJobs.filter((job) => job.status === "queued" || job.status === "running");
    const latestTerminal = scrapeJobs
      .filter((job) => job.status !== "queued" && job.status !== "running")
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    return [...active, ...(latestTerminal ? [latestTerminal] : [])]
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  function renderScrapes(): void {
    if (disposed || signal.aborted) return;
    disposeHandles(scrapeHandles);
    scrapeHandles = [];
    scrapeStrip.replaceChildren();
    const jobs = visibleScrapeJobs();
    scrapeStrip.hidden = jobs.length === 0 && !scrapeError;
    if (scrapeError) {
      scrapeStrip.append(element(document, "p", "lp-scrape-error", scrapeError));
      return;
    }
    for (const job of jobs) {
      const card = element(document, "article", `lp-scrape-job lp-scrape-${job.status}`);
      const head = element(document, "div", "lp-scrape-job-head");
      const title = element(document, "strong", "lp-scrape-title", job.courseTitle ?? job.input.label);
      title.title = job.input.label;
      head.append(title);
      head.append(element(document, "span", "lp-scrape-state", scrapeStateLabel(job)));
      card.append(head);
      const meta = element(document, "p", "lp-scrape-meta");
      const elapsed = element(document, "span", "lp-scrape-elapsed", elapsedLabel(job));
      elapsed.dataset.scrapeElapsed = job.id;
      meta.append(elapsed, document.createTextNode(` · ${scrapeStatsLabel(job)}`));
      card.append(meta);
      if (job.importedSources?.length) {
        card.append(element(
          document,
          "p",
          "lp-scrape-meta",
          `Imported ${job.importedSources.length} source${job.importedSources.length === 1 ? "" : "s"}.`,
        ));
      }
      if (job.error) card.append(element(document, "p", "lp-scrape-error", job.error));
      else if (job.lastError && (job.status === "queued" || job.status === "running")) {
        card.append(element(document, "p", "lp-scrape-warning", `Last retry: ${job.lastError}`));
      }
      for (const warning of (job.warnings ?? []).slice(0, 2)) {
        card.append(element(document, "p", "lp-scrape-warning", warning));
      }
      if (job.status === "queued" || job.status === "running") {
        const cancelHost = element(document, "span", "lp-button-host lp-scrape-cancel");
        card.append(cancelHost);
        scrapeHandles.push(ctx.ui.mountButton(
          cancelHost,
          {
            label: "Cancel scrape",
            variant: "outline",
            size: "xs",
            onClick: () => {
              void cancelScrape(job.id);
            },
          },
          { signal },
        ));
      }
      scrapeStrip.append(card);
    }
  }

  async function cancelScrape(id: string): Promise<void> {
    if (disposed || signal.aborted) return;
    scrapeError = null;
    try {
      await ctx.call("scrapes.cancel", { id, requestId: requestId() });
      if (disposed || signal.aborted) return;
      await refreshScrapes();
    } catch (problem) {
      if (disposed || signal.aborted) return;
      scrapeError = `Could not cancel the scrape: ${errorMessage(problem)}`;
      renderScrapes();
    }
  }

  async function refreshScrapes(): Promise<void> {
    if (disposed || signal.aborted) return;
    const conversationId = conversation?.id;
    const version = ++scrapeLoadVersion;
    if (!conversationId) {
      scrapeJobs = [];
      scrapeError = null;
      renderScrapes();
      return;
    }
    try {
      const result = await ctx.call<{ scrapes: CourseScrapeJobView[] }>("scrapes.list", {
        architectChatId: conversationId,
      });
      if (disposed || signal.aborted || version !== scrapeLoadVersion) return;
      scrapeJobs = [...result.scrapes];
      scrapeError = null;
      renderScrapes();
    } catch (problem) {
      if (disposed || signal.aborted || version !== scrapeLoadVersion) return;
      scrapeError = `Could not load course scrape status: ${errorMessage(problem)}`;
      renderScrapes();
    }
  }

  function clearMessages(): void {
    disposeHandles(historyHandles);
    disposeHandles(liveHandles);
    historyHandles = [];
    liveHandles = [];
    history.replaceChildren();
    live.replaceChildren();
    renderedHistoryKey = null;
    historyTurns = 0;
  }

  function appendTurn(
    target: HTMLElement,
    handles: PluginWidgetHandle<unknown>[],
    role: "user" | "assistant",
    text: string,
    partial = false,
  ): void {
    const article = element(
      document,
      "article",
      `lp-chat-turn lp-chat-${role}${partial ? " lp-chat-partial" : ""}`,
    );
    article.dataset.role = role;
    article.append(
      element(document, "span", "lp-chat-role", role === "user" ? "You" : "Architect"),
    );
    if (role === "assistant") {
      const host = element(document, "div", "lp-chat-markdown");
      article.append(host);
      handles.push(ctx.ui.mountMarkdown(host, { text }, { signal }));
    } else {
      article.append(element(document, "p", "lp-chat-text", text));
    }
    target.append(article);
  }

  /** Reasoning and tool activity. Streaming parts read as in progress; committed
   * ones read as finished, with reasoning collapsed so history stays scannable. */
  function appendProgress(target: HTMLElement, message: unknown, streaming: boolean): number {
    if (!message || typeof message !== "object") return 0;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return 0;
    let count = 0;
    for (const part of content as TextPart[]) {
      if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
        if (streaming) {
          const block = element(document, "div", "lp-chat-reasoning");
          block.append(element(document, "span", "lp-chat-role", "Architect reasoning"));
          block.append(element(document, "p", "lp-chat-text", part.thinking));
          target.append(block);
        } else {
          const block = element(document, "details", "lp-chat-reasoning");
          block.append(element(document, "summary", "lp-chat-role", "Architect reasoning"));
          block.append(element(document, "p", "lp-chat-text", part.thinking));
          target.append(block);
        }
        count++;
      } else if (part?.type === "toolCall" && typeof part.name === "string") {
        target.append(
          element(document, "p", "lp-chat-activity", streaming ? `Using ${part.name}…` : `Used ${part.name}`),
        );
        count++;
      }
    }
    return count;
  }

  function renderHistory(): number {
    disposeHandles(historyHandles);
    historyHandles = [];
    history.replaceChildren();
    let turns = 0;
    for (const message of conversation?.messages ?? []) {
      if ((message as { role?: string }).role === "assistant") {
        turns += appendProgress(history, message, false);
      }
      const text = messageText(message);
      if (!text) continue;
      const role = (message as { role: string }).role === "user" ? "user" : "assistant";
      appendTurn(history, historyHandles, role, text);
      turns += 1;
    }
    return turns;
  }

  function renderLive(): number {
    disposeHandles(liveHandles);
    liveHandles = [];
    live.replaceChildren();
    if (!conversation?.partial) return 0;
    let turns = appendProgress(live, conversation.partial, true);
    const text = messageText(conversation.partial);
    if (text) {
      appendTurn(live, liveHandles, "assistant", text, true);
      turns += 1;
    }
    return turns;
  }

  function renderMessages(): void {
    if (disposed || signal.aborted) return;
    const distanceFromBottom = log.scrollHeight - log.scrollTop - log.clientHeight;
    const shouldStickBottom = distanceFromBottom < 48 || log.scrollHeight === 0;
    // Committed messages are append-only, so id + count identifies the history.
    const key = conversation ? `${conversation.id}:${conversation.messages.length}` : "";
    if (key !== renderedHistoryKey) {
      historyTurns = renderHistory();
      renderedHistoryKey = key;
    }
    const liveTurns = renderLive();
    emptyChat.hidden = historyTurns + liveTurns > 0;
    if (shouldStickBottom && log.scrollHeight > 0) {
      log.scrollTop = log.scrollHeight;
    }
  }

  function setConversation(snapshot: PluginAgentSnapshot | null): void {
    if (disposed || signal.aborted) return;
    ++loadVersion;
    conversation = snapshot;
    error = null;
    renderMessages();
    renderStatus();
    updateComposer();
    void refreshScrapes();
  }

  function startNew(): void {
    if (signal.aborted || disposed) return;
    if (busy()) {
      error = "Stop the current Architect run before starting a new path.";
      renderStatus();
      return;
    }
    // Do not allocate a conversation until the learner has chosen the model.
    newDraft = true;
    if (conversation) {
      draft = "";
      model = undefined;
      thinking = undefined;
    }
    setConversation(null);
  }

  async function create(): Promise<string | null> {
    if (signal.aborted || disposed || creating) return null;
    creating = true;
    error = null;
    renderStatus();
    updateComposer();
    try {
      const result = await ctx.call<{ conversation: PluginAgentSnapshot }>("architect.create", {
        requestId: requestId(),
        ...(model
          ? {
              model: {
                provider: model.provider,
                id: model.id,
                ...(thinking === undefined ? {} : { thinkingLevel: thinking }),
              },
            }
          : {}),
      });
      if (signal.aborted || disposed) return null;
      newDraft = false;
      setConversation(result.conversation);
      return result.conversation.id;
    } catch (problem) {
      if (signal.aborted || disposed) return null;
      error = `Could not start the Architect: ${errorMessage(problem)}`;
      renderStatus();
      return null;
    } finally {
      creating = false;
      renderStatus();
      updateComposer();
    }
  }

  async function load(conversationId: string): Promise<void> {
    if (signal.aborted || disposed) return;
    const version = ++loadVersion;
    try {
      const result = await ctx.call<{ conversation: PluginAgentSnapshot }>("architect.get", {
        id: conversationId,
      });
      if (signal.aborted || disposed || version !== loadVersion) return;
      model = undefined;
      thinking = undefined;
      newDraft = false;
      setConversation(result.conversation);
    } catch (problem) {
      if (signal.aborted || disposed || version !== loadVersion) return;
      error = `Could not load the Architect conversation: ${errorMessage(problem)}`;
      renderStatus();
    }
  }

  async function refresh(conversationId: string, messageCount?: number): Promise<void> {
    if (signal.aborted || disposed) return;
    const current = conversation;
    if (!current || current.id !== conversationId || messageCount !== current.messages.length) {
      return load(conversationId);
    }
    const version = ++loadVersion;
    try {
      const result = await ctx.call<{ progress: ArchitectProgress }>("architect.progress", {
        id: conversationId,
      });
      if (signal.aborted || disposed || version !== loadVersion) return;
      const progress = result.progress;
      // History moved on (or the conversation changed) between the hint and the read.
      if (conversation !== current || progress.messageCount !== current.messages.length) {
        return load(conversationId);
      }
      const { partial: _partial, error: _error, ...committed } = current;
      setConversation({
        ...committed,
        status: progress.status,
        pending: progress.pending,
        updatedAt: progress.updatedAt,
        ...(progress.error === undefined ? {} : { error: progress.error }),
        ...(progress.partial === undefined ? {} : { partial: progress.partial }),
      });
    } catch (problem) {
      if (signal.aborted || disposed || version !== loadVersion) return;
      error = `Could not load the Architect conversation: ${errorMessage(problem)}`;
      renderStatus();
    }
  }

  async function send(): Promise<void> {
    if (signal.aborted || disposed || busy()) return;
    const text = draft.trim();
    if (!text) return;
    if (!conversation) {
      const id = await create();
      if (!id) return;
    }
    if (!conversation || signal.aborted || disposed) return;
    sending = true;
    error = null;
    renderStatus();
    updateComposer();
    try {
      const result = await ctx.call<{ conversation: PluginAgentSnapshot }>("architect.send", {
        id: conversation.id,
        text,
        requestId: requestId(),
      });
      if (signal.aborted || disposed) return;
      draft = "";
      setConversation(result.conversation);
    } catch (problem) {
      if (signal.aborted || disposed) return;
      error = `Could not send the message: ${errorMessage(problem)}`;
      renderStatus();
    } finally {
      sending = false;
      updateComposer();
    }
  }

  async function discuss(text: string): Promise<void> {
    if (signal.aborted || disposed) return;
    draft = text;
    updateComposer();
    if (!conversation) {
      const id = await create();
      if (!id || signal.aborted || disposed) return;
    }
    if (busy()) return;
    await send();
  }

  async function stop(): Promise<void> {
    if (signal.aborted || disposed || !conversation) return;
    error = null;
    try {
      const result = await ctx.call<{ conversation: PluginAgentSnapshot }>("architect.abort", {
        id: conversation.id,
        requestId: requestId(),
      });
      if (signal.aborted || disposed) return;
      setConversation(result.conversation);
    } catch (problem) {
      if (signal.aborted || disposed) return;
      error = `Could not stop the Architect: ${errorMessage(problem)}`;
      renderStatus();
    }
  }

  async function uploadFile(file: File): Promise<void> {
    if (signal.aborted || disposed || uploading) return;
    uploading = true;
    uploadButton.update({ label: "Upload PDF or text", disabled: true });
    workspaceUploadButton.update({ label: "Add to workspace", disabled: true });
    uploadStatus.className = "lp-upload-status";
    delete uploadStatus.dataset.state;
    try {
      if (uploadMode === "workspace") {
        await uploadToWorkspace(file);
      } else {
        await uploadToSources(file);
      }
    } finally {
      uploading = false;
      if (!signal.aborted && !disposed) {
        uploadButton.update({ disabled: false });
        workspaceUploadButton.update({ disabled: false });
      }
    }
  }

  /** The default corpus flow: convert and store once in the global, hash-
   * deduplicated source library. Notices surface here, as always. */
  async function uploadToSources(file: File): Promise<void> {
    uploadStatus.textContent = `Converting ${file.name}…`;
    try {
      const converted = await ctx.documents.toMarkdown(file, { signal });
      if (signal.aborted || disposed) return;
      const saved = await ctx.call<{ reference: { name: string }; deduplicated: boolean }>(
        "sources.save",
        { name: converted.name, markdown: converted.markdown },
      );
      if (signal.aborted || disposed) return;
      const notices = converted.notices.length > 0 ? ` ${converted.notices.join(" ")}` : "";
      uploadStatus.textContent = saved.deduplicated
        ? `${saved.reference.name} was already in your sources.${notices}`
        : `Added ${saved.reference.name} to your sources.${notices}`;
      uploadStatus.dataset.state = "success";
    } catch (problem) {
      if (signal.aborted || disposed) return;
      uploadStatus.textContent = `Could not use ${file.name}: ${errorMessage(problem)}`;
      uploadStatus.dataset.state = "error";
    }
  }

  /** The workspace filing flow (phase 4): convert, then the learner picks the
   * nodes the document grounds in a dialog over this pane. One learner write
   * (workspace.saveSource) stores the document in the global source library
   * and files the manifest entry that references its id — no content is ever
   * copied into the workspace. Cancelling writes nothing. */
  async function uploadToWorkspace(file: File): Promise<void> {
    const target = options.uploadTarget?.() ?? null;
    if (!target) {
      uploadStatus.textContent =
        "Select a path first: a workspace upload is filed in the selected path's workspace.";
      uploadStatus.dataset.state = "error";
      return;
    }
    uploadStatus.textContent = `Converting ${file.name}…`;
    try {
      const converted = await ctx.documents.toMarkdown(file, { signal });
      if (signal.aborted || disposed) return;
      const filed = await openFileInWorkspaceDialog(
        converted.name,
        converted.markdown,
        converted.notices,
        target,
      );
      if (signal.aborted || disposed) return;
      if (filed) {
        const suffix = converted.notices.length > 0 ? ` ${converted.notices.join(" ")}` : "";
        uploadStatus.textContent = `Filed ${converted.name} in the workspace.${suffix}`;
        uploadStatus.dataset.state = "success";
      } else {
        uploadStatus.textContent = `Cancelled; ${file.name} was not saved.`;
      }
    } catch (problem) {
      if (signal.aborted || disposed) return;
      uploadStatus.textContent = `Could not use ${file.name}: ${errorMessage(problem)}`;
      uploadStatus.dataset.state = "error";
    }
  }

  /** Filing dialog: the node picker is the one filing surface, shared with the
   * workspace pane. Resolves true when the learner saved, false when the
   * dialog closed any other way; the status line reports either outcome. */
  function openFileInWorkspaceDialog(
    name: string,
    markdown: string,
    notices: readonly string[],
    target: ArchitectUploadTarget,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let close: () => void = () => {};
      let saved = false;
      const dialog = ctx.ui.openDialog(
        {
          title: `File “${name}” in Workspace`,
          content: (content: HTMLElement, contentSignal: AbortSignal): (() => void) | undefined => {
            const dialogDocument = content.ownerDocument;
            const root = element(dialogDocument, "div", "lp-workspace-source-dialog");
            root.append(
              element(
                dialogDocument,
                "p",
                "lp-muted",
                `Stored once in your source library and filed in this path's workspace. Pick the nodes it grounds (${DOCUMENT_LINK_REL}); leave all unchecked to keep it unlinked.`,
              ),
            );
            if (notices.length > 0) {
              root.append(element(dialogDocument, "p", "lp-muted", notices.join(" ")));
            }
            const pickerLabel = element(dialogDocument, "span", "lp-field-label", "Linked nodes");
            const picker = buildNodePicker(
              dialogDocument,
              target.path,
              new Set(target.nodeId ? [target.nodeId] : []),
            );
            root.append(pickerLabel, picker.root);

            const error = element(dialogDocument, "p", "lp-dialog-error");
            error.setAttribute("role", "alert");
            error.hidden = true;

            const actions = element(dialogDocument, "div", "lp-dialog-actions");
            const cancelHost = element(dialogDocument, "span", "lp-button-host");
            const saveHost = element(dialogDocument, "span", "lp-button-host");
            actions.append(cancelHost, saveHost);
            root.append(error, actions);
            content.append(root);

            const cancel = ctx.ui.mountButton(
              cancelHost,
              {
                label: "Cancel",
                variant: "outline",
                size: "sm",
                onClick: () => close(),
              },
              { signal: contentSignal },
            );
            const save = ctx.ui.mountButton(
              saveHost,
              {
                label: "Save to Workspace",
                variant: "default",
                size: "sm",
                onClick: async () => {
                  if (contentSignal.aborted) return;
                  error.hidden = true;
                  save.update({ disabled: true, label: "Saving…" });
                  try {
                    await ctx.call("workspace.saveSource", {
                      pathId: target.path.id,
                      name,
                      markdown,
                      links: picker.checked().map((nodeId) => ({ to: nodeId, rel: DOCUMENT_LINK_REL })),
                    });
                    if (contentSignal.aborted) return;
                    saved = true;
                    close();
                  } catch (problem) {
                    if (contentSignal.aborted) return;
                    error.textContent = `Could not file the document: ${errorMessage(problem)}`;
                    error.hidden = false;
                    save.update({ disabled: false, label: "Save to Workspace" });
                  }
                },
              },
              { signal: contentSignal },
            );
            return () => {
              cancel.dispose();
              save.dispose();
              root.remove();
              // The dialog chrome's own close is the cancel path: this fires
              // whether the learner saved or closed, so the status line can
              // report the outcome either way.
              resolve(saved);
            };
          },
        },
        { signal },
      );
      close = (): void => {
        dialog.dispose();
      };
    });
  }

  const onFileChange = (): void => {
    if (signal.aborted || disposed) return;
    const file = fileInput.files?.item(0) ?? null;
    fileInput.value = "";
    if (file) void uploadFile(file);
  };
  fileInput.addEventListener("change", onFileChange, { signal });

  composerHandle = ctx.ui.mountStandardComposer(composerHost, composerProps(), { signal });
  updateComposer();
  renderMessages();
  renderStatus();

  // Progress counters arrive through backend events; elapsed time is purely
  // derived, so update its text nodes in place without remounting buttons.
  const scrapeTicker = setInterval(() => {
    if (disposed || signal.aborted) return;
    if (!scrapeJobs.some((job) => job.status === "queued" || job.status === "running")) return;
    for (const node of scrapeStrip.querySelectorAll<HTMLElement>("[data-scrape-elapsed]")) {
      const job = scrapeJobs.find((candidate) => candidate.id === node.dataset.scrapeElapsed);
      if (job) node.textContent = elapsedLabel(job);
    }
  }, 1_000);
  signal.addEventListener("abort", () => clearInterval(scrapeTicker), { once: true });

  return {
    element: root,
    startNew,
    load,
    refresh,
    refreshScrapes,
    setConversation,
    discuss,
    conversationId: () => conversation?.id ?? null,
    isNewDraft: () => newDraft,
    uploadFile,
    setClosable(closable: boolean) {
      if (disposed || signal.aborted) return;
      closeHost.hidden = !closable || !options.onClose;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(scrapeTicker);
      fileInput.removeEventListener("change", onFileChange);
      clearMessages();
      disposeHandles(scrapeHandles);
      scrapeHandles = [];
      closeButton?.dispose();
      uploadButton.dispose();
      workspaceUploadButton.dispose();
      composerHandle?.dispose();
      composerHandle = null;
      root.remove();
    },
  };
}
