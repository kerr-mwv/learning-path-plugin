/** Dedicated Learning Paths Settings page.
 *
 * Three sections on one lazily mounted page:
 * - artifact defaults per node type, each showing the framework's justification
 *   for every option and the recommendation for that node type;
 * - the Architect model preference: follow the host strong slot, or override
 *   with the host model/thinking pickers;
 * - path management. Deletion removes only this plugin's path record and any
 *   converted source files no surviving path uses. Native LearnHarness chats and
 *   Knowledge Graph records are host-owned and are never touched.
 *
 * The host does not persist plugin settings for us. Every accepted change is
 * written through `settings.save`, and the saved record is fed back into the
 * controlled widgets; failures are shown inline.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  PluginDialogProps,
  PluginFrontendContext,
  PluginModelValue,
  PluginSettingsRow,
  PluginSettingsSchema,
  PluginWidgetHandle,
} from "learnharness-plugin-api";
import {
  ARTIFACT_CATALOG,
  NODE_TYPES,
  PEDAGOGY_PROFILES,
  TARGET_DEPTHS,
  artifactCatalogEntry,
  defaultArtifactFor,
  recommendedArtifactsFor,
} from "./domain.ts";
import type {
  ArchitectPreferences,
  ArtifactType,
  NodeType,
  OpenCodeAcpSettings,
  OpenCodePermissionMode,
  PedagogyProfile,
  PedagogySettings,
  PluginSettings,
  TargetDepth,
  ThinkingLevelName,
} from "./domain.ts";
import { EVENT_PATHS_CHANGED, EVENT_SETTINGS_CHANGED } from "./topics.ts";
import { triggerBrowserDownload } from "./export.ts";
import type { ExportedLearningPath, ExportFormat } from "./export.ts";
import { NODE_TYPE_LABELS, artifactLabel } from "./view/labels.ts";

interface PathSummary {
  readonly id: string;
  readonly title: string;
  readonly moduleCount: number;
  readonly nodeCount: number;
}

interface SettingsResult {
  readonly settings: PluginSettings;
  /** The new Architect model waits for a running Architect conversation to finish. */
  readonly modelPending?: boolean;
}

interface PathsResult {
  readonly paths: readonly PathSummary[];
}

interface DeleteResult {
  readonly deleted: boolean;
  readonly removedSources: readonly string[];
  readonly retainedSources: readonly string[];
  readonly preservedChats: number;
  readonly knowledgeGraphRecordsChanged: number;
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

function errorMessage(problem: unknown): string {
  if (problem instanceof Error && problem.message.trim()) return problem.message;
  return typeof problem === "string" && problem.trim() ? problem : "Unexpected error.";
}

/** A section wrapper with a heading and an optional intro paragraph. */
function section(document: Document, container: HTMLElement, title: string, intro?: string): HTMLElement {
  const wrapper = element(document, "section", "lp-settings-section");
  wrapper.append(element(document, "h2", "lp-settings-heading", title));
  if (intro !== undefined) wrapper.append(element(document, "p", "lp-muted", intro));
  container.append(wrapper);
  return wrapper;
}

export function mountSettingsPage(
  ctx: PluginFrontendContext,
  container: HTMLElement,
  signal: AbortSignal,
): () => void {
  const document = container.ownerDocument;
  const root = element(document, "div", "lp-settings");
  container.append(root);

  root.append(element(document, "h1", "lp-settings-title", "Learning Paths"));
  root.append(
    element(
      document,
      "p",
      "lp-muted",
      "Defaults for generated artifacts, the Architect's model, and safe path deletion. Every change saves immediately.",
    ),
  );
  const status = element(document, "p", "lp-settings-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  root.append(status);

  const artifactsSection = section(
    document,
    root,
    "Artifact defaults",
    "Per node type. A node override and then a path default still win; the framework's recommendation is the fallback.",
  );
  const artifactRowsHost = element(document, "div", "lp-settings-rows");
  artifactsSection.append(artifactRowsHost);

  const catalogDetails = element(document, "details", "lp-artifact-catalog");
  catalogDetails.open = true;
  catalogDetails.append(
    element(document, "summary", undefined, "Why the framework recommends each artifact"),
  );
  for (const entry of ARTIFACT_CATALOG) {
    const card = element(document, "article", "lp-artifact-option");
    card.dataset.artifactType = entry.type;
    card.append(element(document, "h3", "lp-artifact-option-title", entry.label));
    card.append(element(document, "p", "lp-artifact-justification", entry.justification));
    card.append(
      element(
        document,
        "p",
        "lp-muted",
        `Best suited for: ${entry.bestFor.map((type) => NODE_TYPE_LABELS[type]).join(", ")}.`,
      ),
    );
    catalogDetails.append(card);
  }
  artifactsSection.append(catalogDetails);

  const graphSection = section(
    document,
    root,
    "Graph-informed tutoring (experimental)",
    "Off by default. Read-only graph context is available only to linked teaching and practice agents; it never changes the path or claims mastery.",
  );
  const graphHost = element(document, "div", "lp-settings-rows");
  graphSection.append(graphHost);

  const mapSection = section(
    document,
    root,
    "Learner-first map revisiting (experimental)",
    "Off by default. For relational-map teaching sessions, the learner makes the current map first and may optionally supply an earlier map for review afterward.",
  );
  const mapHost = element(document, "div", "lp-settings-rows");
  mapSection.append(mapHost);

  const opencodeSection = section(
    document,
    root,
    "OpenCode ACP agency (experimental)",
    "Off by default. Lets the Path Architect, linked Teaching/Practice sessions, and optionally normal LearnHarness chats delegate complex research, web links, codebase inspection, and command execution to an `opencode acp` session when necessary.",
  );
  const opencodeRowsHost = element(document, "div", "lp-settings-rows");
  const opencodeFieldsHost = element(document, "div", "lp-opencode-fields");
  opencodeSection.append(opencodeRowsHost, opencodeFieldsHost);

  const pedagogySection = section(
    document,
    root,
    "Pedagogy profile & target depth",
    "Shapes how the Architect designs paths and how child sessions pitch their teaching. The profile is applied silently — it influences design decisions without being mentioned to the learner.",
  );
  const pedagogyRowsHost = element(document, "div", "lp-settings-rows");
  const pedagogyFieldsHost = element(document, "div", "lp-pedagogy-fields");
  pedagogySection.append(pedagogyRowsHost, pedagogyFieldsHost);

  const architectSection = section(
    document,
    root,
    "Path Architect model",
    "Follow the host's strong slot, or override the model and thinking level for Architect conversations only.",
  );
  const architectHost = element(document, "div", "lp-architect-settings");
  architectSection.append(architectHost);

  const pathsSection = section(
    document,
    root,
    "Path management",
    "Deleting a path removes only this plugin's records and orphaned converted source files. Native LearnHarness chats and Knowledge Graph records are never deleted.",
  );
  const pathsHost = element(document, "div", "lp-settings-paths");
  pathsSection.append(pathsHost);

  let settings: PluginSettings = { artifactDefaults: {} };
  /** Unsaved "override is on but no model chosen yet" draft; never persisted. */
  let overrideDraft: ArchitectPreferences | null = null;
  let summaries: readonly PathSummary[] = [];
  let artifactRows: PluginWidgetHandle<PluginSettingsSchema> | null = null;
  let graphRows: PluginWidgetHandle<PluginSettingsSchema> | null = null;
  let graphSaving = false;
  let mapRows: PluginWidgetHandle<PluginSettingsSchema> | null = null;
  let mapSaving = false;
  let opencodeRows: PluginWidgetHandle<PluginSettingsSchema> | null = null;
  let opencodeSaving = false;
  let opencodeHandles: PluginWidgetHandle<unknown>[] = [];
  let pedagogyRows: PluginWidgetHandle<PluginSettingsSchema> | null = null;
  let pedagogySaving = false;
  let pedagogyHandles: PluginWidgetHandle<unknown>[] = [];
  let probeStatusText: string | null = null;
  let probeStatusKind: "info" | "error" = "info";
  let probedModels: readonly { readonly value: string; readonly name: string }[] = [];
  let architectHandles: PluginWidgetHandle<unknown>[] = [];
  let pathHandles: PluginWidgetHandle<unknown>[] = [];
  const dialogs: PluginWidgetHandle<PluginDialogProps>[] = [];
  let loadToken = 0;
  let disposed = false;

  const live = (token: number): boolean => !disposed && !signal.aborted && token === loadToken;

  function setStatus(message: string | null, kind: "info" | "error" = "info"): void {
    if (disposed || signal.aborted) return;
    status.textContent = message ?? "";
    status.hidden = message === null;
    delete status.dataset.state;
    if (message !== null) status.dataset.state = kind;
  }

  function clearOpencodeFields(): void {
    for (const handle of opencodeHandles.reverse()) handle.dispose();
    opencodeHandles = [];
    opencodeFieldsHost.replaceChildren();
  }

  function clearPedagogyFields(): void {
    for (const handle of pedagogyHandles.reverse()) handle.dispose();
    pedagogyHandles = [];
    pedagogyFieldsHost.replaceChildren();
  }

  function clearArchitect(): void {
    for (const handle of architectHandles.reverse()) handle.dispose();
    architectHandles = [];
    architectHost.replaceChildren();
  }

  function clearPaths(): void {
    for (const handle of pathHandles.reverse()) handle.dispose();
    pathHandles = [];
    pathsHost.replaceChildren();
  }

  const chooseArtifact = async (type: NodeType, value: string): Promise<void> => {
    const artifactDefaults = { ...settings.artifactDefaults };
    if (value === "") delete artifactDefaults[type];
    else artifactDefaults[type] = value as ArtifactType;
    await saveSettings({ ...settings, artifactDefaults });
  };

  function artifactRowsFor(state: PluginSettings): PluginSettingsRow[] {
    return NODE_TYPES.map((type) => {
      const chosen = state.artifactDefaults[type];
      const fallback = defaultArtifactFor(type);
      const current = artifactCatalogEntry(chosen ?? fallback);
      const recommended = recommendedArtifactsFor(type)
        .map((artifact) => artifactLabel(artifact))
        .join(", ");
      return {
        key: `artifact-${type}`,
        type: "dropdown" as const,
        label: NODE_TYPE_LABELS[type],
        description: `Recommended: ${recommended}. Current choice — why: ${current.justification}`,
        value: chosen ?? "",
        options: [
          {
            value: "",
            label: `Framework default — ${artifactLabel(fallback)}`,
          },
          ...ARTIFACT_CATALOG.map((entry) => ({ value: entry.type, label: entry.label })),
        ],
        onChange: (value: string) => chooseArtifact(type, value),
      };
    });
  }

  function renderArtifactRows(): void {
    if (disposed || signal.aborted) return;
    const rows = artifactRowsFor(settings);
    if (artifactRows) artifactRows.update({ rows });
    else artifactRows = ctx.ui.mountSettingsRows(artifactRowsHost, { rows }, { signal });
  }

  function renderGraphRows(): void {
    if (disposed || signal.aborted) return;
    const rows: PluginSettingsRow[] = [{
      key: "graph-context-enabled",
      type: "toggle",
      label: "Use graph context for teaching and practice",
      description: "Choose better questions from prior knowledge; reveal connections only after the learner's attempt. No graph content appears in the path UI.",
      value: settings.graphContextEnabled === true,
      disabled: graphSaving || mapSaving,
      onChange: async (value: boolean) => {
        if (graphSaving || mapSaving) return;
        graphSaving = true;
        renderGraphRows();
        renderMapRows();
        try {
          await saveSettings({ ...settings, graphContextEnabled: value });
        } finally {
          graphSaving = false;
          renderGraphRows();
          renderMapRows();
        }
      },
    }];
    if (graphRows) graphRows.update({ rows });
    else graphRows = ctx.ui.mountSettingsRows(graphHost, { rows }, { signal });
  }

  function renderMapRows(): void {
    if (disposed || signal.aborted) return;
    const rows: PluginSettingsRow[] = [{
      key: "map-revisit-enabled",
      type: "toggle",
      label: "Offer learner-first earlier-map revisits",
      description: "Only linked Teacher sessions with relational-map artifacts; decline or missing maps continue normally.",
      value: settings.mapRevisitEnabled === true,
      disabled: graphSaving || mapSaving,
      onChange: async (value: boolean) => {
        if (graphSaving || mapSaving) return;
        mapSaving = true;
        renderMapRows();
        renderGraphRows();
        try {
          await saveSettings({ ...settings, mapRevisitEnabled: value });
        } finally {
          mapSaving = false;
          renderMapRows();
          renderGraphRows();
        }
      },
    }];
    if (mapRows) mapRows.update({ rows });
    else mapRows = ctx.ui.mountSettingsRows(mapHost, { rows }, { signal });
  }

  function currentOpencodeAcp(): OpenCodeAcpSettings {
    return (
      settings.opencodeAcp ?? {
        enabled: false,
        permissionMode: "full",
        enableForArchitect: true,
        enableForChildSessions: true,
        enableForNormalSessions: true,
      }
    );
  }

  async function saveOpenCodeAcp(next: OpenCodeAcpSettings): Promise<void> {
    if (opencodeSaving) return;
    opencodeSaving = true;
    renderOpencodeSection();
    try {
      await saveSettings({ ...settings, opencodeAcp: next });
    } finally {
      opencodeSaving = false;
      renderOpencodeSection();
    }
  }

  async function updateOpencodeAcp(patch: Partial<OpenCodeAcpSettings>): Promise<void> {
    await saveOpenCodeAcp({ ...currentOpencodeAcp(), ...patch });
  }

  function renderOpencodeSection(): void {
    if (disposed || signal.aborted) return;
    const acp = currentOpencodeAcp();
    const rows: PluginSettingsRow[] = [
      {
        key: "opencode-acp-enabled",
        type: "toggle",
        label: "Enable OpenCode ACP delegation",
        description: "Expose delegation tools so agents can launch `opencode acp` for links, search, file inspection, and complex execution.",
        value: acp.enabled,
        disabled: opencodeSaving,
        onChange: (value: boolean) => updateOpencodeAcp({ enabled: value }),
      },
      ...(acp.enabled
        ? [
            {
              key: "opencode-acp-architect",
              type: "toggle" as const,
              label: "Allow Path Architect to use OpenCode ACP",
              description: "Adds `start_course_scrape` and `opencode_delegate` to the Path Architect. Full-course scrapes always run with full OpenCode access.",
              value: acp.enableForArchitect,
              disabled: opencodeSaving,
              onChange: (value: boolean) => updateOpencodeAcp({ enableForArchitect: value }),
            },
            {
              key: "opencode-acp-child",
              type: "toggle" as const,
              label: "Allow linked Teaching & Practice chats to use OpenCode ACP",
              description: "Adds `learning_path_opencode_delegate` to linked tutor and practice turns.",
              value: acp.enableForChildSessions,
              disabled: opencodeSaving,
              onChange: (value: boolean) => updateOpencodeAcp({ enableForChildSessions: value }),
            },
            {
              key: "opencode-acp-normal",
              type: "toggle" as const,
              label: "Allow normal (unlinked) LearnHarness chats to use OpenCode ACP",
              description: "Adds `learning_path_opencode_delegate` to regular Teaching & Practice chats even when not linked to a Learning Path.",
              value: acp.enableForNormalSessions !== false,
              disabled: opencodeSaving,
              onChange: (value: boolean) => updateOpencodeAcp({ enableForNormalSessions: value }),
            },
            {
              key: "opencode-acp-permission",
              type: "dropdown" as const,
              label: "Permission authority",
              description: "How `session/request_permission` prompts from OpenCode ACP are answered automatically.",
              value: acp.permissionMode,
              disabled: opencodeSaving,
              options: [
                { value: "full", label: "Full unrestricted agency (auto-approve all)" },
                { value: "workspace", label: "Workspace-scoped (reads/web + cwd actions)" },
                { value: "read_only", label: "Read-only research (reads/web only)" },
              ],
              onChange: (value: string) =>
                updateOpencodeAcp({ permissionMode: value as OpenCodePermissionMode }),
            },
          ]
        : []),
    ];
    if (opencodeRows) opencodeRows.update({ rows });
    else opencodeRows = ctx.ui.mountSettingsRows(opencodeRowsHost, { rows }, { signal });

    clearOpencodeFields();
    if (!acp.enabled) return;

    const commandField = element(document, "label", "lp-field");
    commandField.append(element(document, "span", "lp-field-label", "OpenCode executable (optional)"));
    const commandInput = element(document, "input", "lp-input");
    commandInput.type = "text";
    commandInput.placeholder = "Auto-detect (opencode or ~/.opencode/bin/opencode)";
    commandInput.value = acp.command ?? "";
    commandInput.setAttribute("aria-label", "OpenCode executable");
    commandField.append(commandInput);

    const cwdField = element(document, "label", "lp-field");
    cwdField.append(element(document, "span", "lp-field-label", "Default working directory (optional)"));
    const cwdInput = element(document, "input", "lp-input");
    cwdInput.type = "text";
    cwdInput.placeholder = "Default (host working directory)";
    cwdInput.value = acp.cwd ?? "";
    cwdInput.setAttribute("aria-label", "OpenCode working directory");
    cwdField.append(cwdInput);

    const modelField = element(document, "label", "lp-field");
    modelField.append(element(document, "span", "lp-field-label", "OpenCode model (optional)"));
    const modelInput = element(document, "input", "lp-input");
    modelInput.type = "text";
    modelInput.placeholder = "e.g. devin/gemini-4-hydrogen (leave blank for OpenCode default)";
    modelInput.value = acp.model ?? "";
    modelInput.setAttribute("aria-label", "OpenCode model");
    modelField.append(modelInput);

    opencodeFieldsHost.append(commandField, cwdField, modelField);

    if (probedModels.length > 0) {
      const pickerField = element(document, "label", "lp-field");
      pickerField.append(element(document, "span", "lp-field-label", "Detected OpenCode models"));
      const select = element(document, "select", "lp-select");
      select.setAttribute("aria-label", "Detected OpenCode models");
      const blank = element(document, "option", undefined, "Select a detected model…");
      blank.value = "";
      select.append(blank);
      for (const option of probedModels) {
        const opt = element(document, "option", undefined, `${option.name} (${option.value})`);
        opt.value = option.value;
        if (option.value === acp.model) opt.selected = true;
        select.append(opt);
      }
      select.addEventListener("change", () => {
        if (select.value) modelInput.value = select.value;
      });
      pickerField.append(select);
      opencodeFieldsHost.append(pickerField);
    }

    const actions = element(document, "div", "lp-opencode-actions");
    const saveHost = element(document, "span", "lp-button-host");
    const probeHost = element(document, "span", "lp-button-host");
    actions.append(saveHost, probeHost);
    opencodeFieldsHost.append(actions);

    const probeNote = element(document, "p", "lp-settings-status");
    probeNote.setAttribute("role", "status");
    if (probeStatusText) {
      probeNote.textContent = probeStatusText;
      probeNote.dataset.state = probeStatusKind;
    } else {
      probeNote.hidden = true;
    }
    opencodeFieldsHost.append(probeNote);

    opencodeHandles.push(
      ctx.ui.mountButton(
        saveHost,
        {
          label: "Save OpenCode options",
          variant: "default",
          size: "sm",
          disabled: opencodeSaving,
          onClick: () => {
            const base = currentOpencodeAcp();
            const cleaned: OpenCodeAcpSettings = {
              enabled: base.enabled,
              permissionMode: base.permissionMode,
              enableForArchitect: base.enableForArchitect,
              enableForChildSessions: base.enableForChildSessions,
              enableForNormalSessions: base.enableForNormalSessions !== false,
              ...(commandInput.value.trim() ? { command: commandInput.value.trim() } : {}),
              ...(cwdInput.value.trim() ? { cwd: cwdInput.value.trim() } : {}),
              ...(modelInput.value.trim() ? { model: modelInput.value.trim() } : {}),
            };
            void saveOpenCodeAcp(cleaned);
          },
        },
        { signal },
      ),
    );

    opencodeHandles.push(
      ctx.ui.mountButton(
        probeHost,
        {
          label: "Test OpenCode ACP",
          variant: "outline",
          size: "sm",
          onClick: async () => {
            if (disposed || signal.aborted) return;
            probeStatusKind = "info";
            probeStatusText = "Testing OpenCode ACP…";
            renderOpencodeSection();
            try {
              const result = await ctx.call<{
                available: boolean;
                command: string | null;
                agentName?: string;
                agentVersion?: string;
                currentModel?: string;
                models: readonly { value: string; name: string }[];
                error?: string;
              }>("opencode.probe", {
                ...(commandInput.value.trim() ? { command: commandInput.value.trim() } : {}),
                ...(cwdInput.value.trim() ? { cwd: cwdInput.value.trim() } : {}),
              });
              if (disposed || signal.aborted) return;
              if (result.available) {
                probedModels = result.models;
                probeStatusKind = "info";
                probeStatusText =
                  `Connected: ${result.agentName ?? "OpenCode"} ${result.agentVersion ?? ""}`.trim() +
                  ` (${result.command})` +
                  (result.models.length > 0 ? ` · ${result.models.length} models detected` : "") +
                  (result.currentModel ? ` · default ${result.currentModel}` : "");
              } else {
                probedModels = [];
                probeStatusKind = "error";
                probeStatusText = result.error ?? "OpenCode ACP is unavailable.";
              }
            } catch (problem) {
              if (disposed || signal.aborted) return;
              probedModels = [];
              probeStatusKind = "error";
              probeStatusText = errorMessage(problem);
            }
            renderOpencodeSection();
          },
        },
        { signal },
      ),
    );
  }

  function currentPedagogy(): PedagogySettings {
    return settings.pedagogy ?? { profile: "default", targetDepth: "L3" };
  }

  async function savePedagogy(next: PedagogySettings): Promise<void> {
    if (pedagogySaving) return;
    pedagogySaving = true;
    renderPedagogySection();
    try {
      await saveSettings({ ...settings, pedagogy: next });
    } finally {
      pedagogySaving = false;
      renderPedagogySection();
    }
  }

  async function updatePedagogy(patch: Partial<PedagogySettings>): Promise<void> {
    await savePedagogy({ ...currentPedagogy(), ...patch });
  }

  const PEDAGOGY_PROFILE_LABELS: Record<PedagogyProfile, string> = {
    default: "Default — framework recommendations",
    axiomatic: "Axiomatic — first principles, deductive from definitions",
    model_conditional: "Model-conditional — when models apply and break",
    mechanistic: "Mechanistic — step-by-step how things work",
    applied_quant: "Applied-quant — quantitative problems, real applications",
  };

  const TARGET_DEPTH_LABELS: Record<TargetDepth, string> = {
    L2: "L2 — Familiar (recognize and follow along)",
    L3: "L3 — Working (use with support)",
    L4: "L4 — Fluent (work independently)",
    L5: "L5 — Expert (synthesize and extend)",
  };

  function renderPedagogySection(): void {
    if (disposed || signal.aborted) return;
    const pedagogy = currentPedagogy();
    const rows: PluginSettingsRow[] = [
      {
        key: "pedagogy-profile",
        type: "dropdown",
        label: "Pedagogy profile",
        description: "The epistemic stance the Architect uses when designing paths and choosing node types.",
        value: pedagogy.profile,
        disabled: pedagogySaving,
        options: PEDAGOGY_PROFILES.map((profile) => ({
          value: profile,
          label: PEDAGOGY_PROFILE_LABELS[profile],
        })),
        onChange: (value: string) => updatePedagogy({ profile: value as PedagogyProfile }),
      },
      {
        key: "pedagogy-depth",
        type: "dropdown",
        label: "Target depth",
        description: "How deeply the Architect designs nodes and how child sessions pitch their teaching.",
        value: pedagogy.targetDepth,
        disabled: pedagogySaving,
        options: TARGET_DEPTHS.map((depth) => ({
          value: depth,
          label: TARGET_DEPTH_LABELS[depth],
        })),
        onChange: (value: string) => updatePedagogy({ targetDepth: value as TargetDepth }),
      },
    ];
    if (pedagogyRows) pedagogyRows.update({ rows });
    else pedagogyRows = ctx.ui.mountSettingsRows(pedagogyRowsHost, { rows }, { signal });

    clearPedagogyFields();

    const familiarityField = element(document, "label", "lp-field");
    familiarityField.append(element(document, "span", "lp-field-label", "Familiarity hint (optional)"));
    const familiarityInput = element(document, "input", "lp-input");
    familiarityInput.type = "text";
    familiarityInput.placeholder = "e.g. some calculus, no proof experience";
    familiarityInput.value = pedagogy.familiarityHint ?? "";
    familiarityInput.maxLength = 500;
    familiarityInput.setAttribute("aria-label", "Learner familiarity hint");
    familiarityInput.addEventListener("change", () => {
      if (disposed || signal.aborted) return;
      const trimmed = familiarityInput.value.trim();
      void updatePedagogy({
        familiarityHint: trimmed === "" ? undefined : trimmed,
      });
    });
    familiarityField.append(familiarityInput);
    pedagogyFieldsHost.append(familiarityField);
  }

  function preferences(): ArchitectPreferences {
    return overrideDraft ?? settings.architect ?? { followHostSlot: true };
  }

  async function setFollowHost(value: boolean): Promise<void> {
    const current = preferences();
    if (value) {
      overrideDraft = null;
      await saveSettings({ ...settings, architect: { followHostSlot: true } });
      return;
    }
    // Turning the override on exposes the pickers. The draft is deliberately not
    // saved: an invalid half-configured record must never reach the store.
    overrideDraft = {
      followHostSlot: false,
      ...(current.model === undefined ? {} : { model: current.model }),
      ...(current.thinkingLevel === undefined
        ? {}
        : { thinkingLevel: current.thinkingLevel }),
    };
    renderArchitect();
    setStatus(
      current.model === undefined
        ? "Choose a model to finish the override."
        : "Override ready. Choose a model or keep the current one.",
    );
  }

  async function setArchitectModel(value: PluginModelValue): Promise<void> {
    overrideDraft = null;
    await saveSettings({
      ...settings,
      architect: {
        followHostSlot: false,
        model: { provider: value.provider, id: value.id },
      },
    });
  }

  async function setThinking(value: ThinkingLevel): Promise<void> {
    const current = preferences();
    if (current.model === undefined) return;
    overrideDraft = null;
    await saveSettings({
      ...settings,
      architect: {
        followHostSlot: false,
        model: current.model,
        thinkingLevel: value as ThinkingLevelName,
      },
    });
  }

  function renderArchitect(): void {
    if (disposed || signal.aborted) return;
    clearArchitect();
    const current = preferences();

    const rowsHost = element(document, "div", "lp-settings-rows");
    architectHost.append(rowsHost);
    architectHandles.push(
      ctx.ui.mountSettingsRows(
        rowsHost,
        {
          rows: [
            {
              key: "architect-follow-host",
              type: "toggle" as const,
              label: "Follow the host's strong model",
              description:
                "On: the Architect uses the host strong slot and its thinking preference. Off: choose an explicit plugin override below.",
              value: current.followHostSlot,
              onChange: (value: boolean) => setFollowHost(value),
            },
          ],
        },
        { signal },
      ),
    );

    if (current.followHostSlot) {
      architectHost.append(
        element(
          document,
          "p",
          "lp-muted",
          "Following the host strong slot. Change it in Settings → Agent → Models if you need another default.",
        ),
      );
      return;
    }

    const modelHost = element(document, "div", "lp-model-picker-host");
    architectHost.append(
      element(document, "h3", "lp-settings-subheading", "Architect model override"),
      modelHost,
    );
    const modelValue =
      current.model === undefined
        ? undefined
        : { provider: current.model.provider, id: current.model.id };
    architectHandles.push(
      ctx.ui.mountModelPicker(
        modelHost,
        {
          value: modelValue,
          onChange: (value: PluginModelValue) => setArchitectModel(value),
        },
        { signal },
      ),
    );

    const thinkingHost = element(document, "div", "lp-thinking-picker-host");
    architectHost.append(
      element(document, "h3", "lp-settings-subheading", "Thinking level"),
      thinkingHost,
    );
    architectHandles.push(
      ctx.ui.mountThinkingPicker(
        thinkingHost,
        {
          model: modelValue,
          value: current.thinkingLevel,
          disabled: modelValue === undefined,
          onChange: (value: ThinkingLevel) => setThinking(value),
        },
        { signal },
      ),
    );
  }

  async function deletePath(summary: PathSummary): Promise<void> {
    try {
      const result = await ctx.call<DeleteResult>("paths.delete", { pathId: summary.id });
      if (disposed || signal.aborted) return;
      let message: string;
      if (!result.deleted) {
        message = `"${summary.title}" was already gone; nothing was removed.`;
      } else {
        const sources =
          result.removedSources.length === 0
            ? "No converted source files became orphaned."
            : `Removed ${result.removedSources.length} orphaned converted source file(s).` +
              (result.retainedSources.length === 0
                ? ""
                : ` ${result.retainedSources.length} source file(s) are still used by another path.`);
        message =
          `Deleted "${summary.title}". ${sources} ${result.preservedChats} native chat link(s) released; ` +
          "native chats and Knowledge Graph records were not touched.";
      }
      await load();
      setStatus(message, "info");
    } catch (problem) {
      if (disposed || signal.aborted) return;
      setStatus(`Could not delete "${summary.title}": ${errorMessage(problem)}`, "error");
    }
  }

  function openDeleteDialog(summary: PathSummary): void {
    if (disposed || signal.aborted) return;
    let dialog: PluginWidgetHandle<PluginDialogProps> | null = null;
    dialog = ctx.ui.openDialog(
      {
        title: `Delete the learning path "${summary.title}"?`,
        content: (content, contentSignal) => {
          content.append(element(document, "h2", "lp-dialog-title", summary.title));
          content.append(
            element(
              document,
              "p",
              "lp-dialog-text",
              `This deletes the plugin's path record (${summary.moduleCount} module(s), ${summary.nodeCount} node(s)) ` +
                "and any converted source files that no other path uses.",
            ),
          );
          content.append(
            element(
              document,
              "p",
              "lp-dialog-text lp-dialog-safe",
              "Native LearnHarness chats and Knowledge Graph records are never deleted by this action.",
            ),
          );
          const actions = element(document, "div", "lp-dialog-actions");
          content.append(actions);

          const keepHost = element(document, "span", "lp-button-host");
          actions.append(keepHost);
          ctx.ui.mountButton(
            keepHost,
            {
              label: "Keep path",
              variant: "outline",
              size: "sm",
              onClick: () => dialog?.dispose(),
            },
            { signal: contentSignal },
          );

          const deleteHost = element(document, "span", "lp-button-host");
          actions.append(deleteHost);
          ctx.ui.mountButton(
            deleteHost,
            {
              label: "Delete path",
              variant: "destructive",
              size: "sm",
              onClick: () => {
                dialog?.dispose();
                void deletePath(summary);
              },
            },
            { signal: contentSignal },
          );
        },
      },
      { signal },
    );
    dialogs.push(dialog);
  }

  async function exportPath(summary: PathSummary, format: ExportFormat): Promise<void> {
    if (disposed || signal.aborted) return;
    try {
      const exported = await ctx.call<ExportedLearningPath>("paths.export", {
        pathId: summary.id,
        format,
      });
      if (disposed || signal.aborted) return;
      triggerBrowserDownload(document, exported);
      setStatus(
        `Exported "${summary.title}" as ${format === "json" ? "JSON" : "Markdown"} (${exported.filename}).`,
        "info",
      );
    } catch (problem) {
      if (disposed || signal.aborted) return;
      setStatus(`Could not export "${summary.title}": ${errorMessage(problem)}`, "error");
    }
  }

  function renderPaths(): void {
    if (disposed || signal.aborted) return;
    clearPaths();
    if (summaries.length === 0) {
      pathsHost.append(
        element(
          document,
          "p",
          "lp-muted",
          "No learning paths yet. Create one from the Path Hub; native sessions stay untouched here.",
        ),
      );
      return;
    }
    const list = element(document, "ul", "lp-settings-path-list");
    for (const summary of summaries) {
      const item = element(document, "li", "lp-settings-path-row");
      item.dataset.pathId = summary.id;
      const text = element(document, "span", "lp-settings-path-text");
      text.append(element(document, "strong", undefined, summary.title));
      text.append(
        element(
          document,
          "span",
          "lp-muted",
          `${summary.moduleCount} module(s) · ${summary.nodeCount} node(s)`,
        ),
      );
      item.append(text);
      const actions = element(document, "span", "lp-settings-path-actions");
      item.append(actions);
      const jsonHost = element(document, "span", "lp-button-host");
      actions.append(jsonHost);
      pathHandles.push(
        ctx.ui.mountButton(
          jsonHost,
          {
            label: "Export JSON",
            variant: "outline",
            size: "xs",
            onClick: () => void exportPath(summary, "json"),
          },
          { signal },
        ),
      );
      const markdownHost = element(document, "span", "lp-button-host");
      actions.append(markdownHost);
      pathHandles.push(
        ctx.ui.mountButton(
          markdownHost,
          {
            label: "Export Markdown",
            variant: "outline",
            size: "xs",
            onClick: () => void exportPath(summary, "markdown"),
          },
          { signal },
        ),
      );
      const host = element(document, "span", "lp-button-host");
      actions.append(host);
      pathHandles.push(
        ctx.ui.mountButton(
          host,
          {
            label: "Delete path…",
            variant: "ghost",
            size: "xs",
            onClick: () => openDeleteDialog(summary),
          },
          { signal },
        ),
      );
      list.append(item);
    }
    pathsHost.append(list);
  }

  async function saveSettings(next: PluginSettings): Promise<boolean> {
    if (disposed || signal.aborted) return false;
    setStatus("Saving…");
    try {
      const result = await ctx.call<SettingsResult>("settings.save", next);
      if (disposed || signal.aborted) return false;
      settings = result.settings;
      showSaved(result.settings, result.modelPending === true);
      return true;
    } catch (problem) {
      if (disposed || signal.aborted) return false;
      setStatus(`Could not save settings: ${errorMessage(problem)}`, "error");
      renderArtifactRows();
      renderGraphRows();
      renderMapRows();
      renderOpencodeSection();
      renderPedagogySection();
      renderArchitect();
      return false;
    }
  }
  function showSaved(saved: PluginSettings, modelPending = false): void {
    settings = saved;
    setStatus(
      modelPending
        ? "Settings saved. The new Architect model applies once the running Architect conversation finishes."
        : "Settings saved.",
    );
    renderArtifactRows();
    renderGraphRows();
    renderMapRows();
    renderOpencodeSection();
    renderPedagogySection();
    renderArchitect();
  }

  async function load(): Promise<void> {
    if (disposed || signal.aborted) return;
    const token = ++loadToken;
    try {
      const [settingsResult, pathsResult] = await Promise.all([
        ctx.call<SettingsResult>("settings.get"),
        ctx.call<PathsResult>("paths.list"),
      ]);
      if (!live(token)) return;
      settings = settingsResult.settings;
      overrideDraft = null;
      summaries = [...(pathsResult.paths ?? [])];
      renderArtifactRows();
      renderGraphRows();
      renderMapRows();
      renderOpencodeSection();
      renderPedagogySection();
      renderArchitect();
      renderPaths();
      setStatus(null);
    } catch (problem) {
      if (!live(token)) return;
      setStatus(`Could not load Learning Path settings: ${errorMessage(problem)}`, "error");
    }
  }

  const offNotification = ctx.onNotification((event) => {
    if (disposed || signal.aborted) return;
    if (event.topic === EVENT_SETTINGS_CHANGED || event.topic === EVENT_PATHS_CHANGED) {
      void load();
    }
  });
  const offResync = ctx.onResync(() => {
    if (disposed || signal.aborted) return;
    void load();
  });

  void load();

  return () => {
    if (disposed) return;
    disposed = true;
    loadToken += 1;
    offNotification();
    offResync();
    for (const handle of dialogs.reverse()) handle.dispose();
    dialogs.length = 0;
    clearOpencodeFields();
    clearPedagogyFields();
    clearArchitect();
    clearPaths();
    artifactRows?.dispose();
    artifactRows = null;
    graphRows?.dispose();
    graphRows = null;
    mapRows?.dispose();
    mapRows = null;
    opencodeRows?.dispose();
    opencodeRows = null;
    pedagogyRows?.dispose();
    pedagogyRows = null;
    root.remove();
  };
}
