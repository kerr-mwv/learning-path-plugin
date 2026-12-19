/** Learning Path — the persistent Path Architect and its server-side tools.
 *
 * One plugin-owned agent definition is registered with `ctx.agents.register`.
 * Registration is reconstructed on every activation from `architect.json`, so a
 * saved conversation keeps working after a restart; unregistering cancels its
 * active runs but never deletes conversation records.
 *
 * The tools are the only way the Architect touches learner data:
 * - `list_uploaded_sources` / `read_uploaded_source_chunk` inspect converted
 *   Markdown that the frontend produced with `ctx.documents.toMarkdown`.
 * - `get_learning_path` returns the id-bearing outline needed for refinement.
 * - `save_learning_path` (or its `save_learning_path_json` fallback) is the single
 *   validated write path for a path, and it links the record to the conversation
 *   that produced it.
 */
import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
  PluginAgentDefinition,
  PluginAgentTool,
  PluginBackendContext,
  PluginModelSpec,
} from "learnharness-plugin-api";
import { ARTIFACT_TYPES, DomainValidationError, NODE_TYPES, PROGRESSION_STATES, parseLearningPath } from "./domain.ts";
import type { LearningPath, UploadedSourceReference } from "./domain.ts";
import type { CourseScrapeManager } from "./course-scraper.ts";
import { practiceSetTargetError } from "./practice-corpus.ts";
import type { PracticeCorpusStore, PracticeTarget } from "./practice-corpus.ts";
import type { PracticeSetKind } from "./practice-extraction.ts";
import { buildArchitectSystemPrompt } from "./framework.ts";
import { runOpenCodeAcpTask } from "./opencode-acp.ts";
import type { OpenCodeRunOptions, OpenCodeRunResult } from "./opencode-acp.ts";
import { StoreError } from "./store.ts";
import type { ArchitectModelConfig, LearningPathStore } from "./store.ts";
import { COURSE_SCRAPE_ARCHITECT_TOOL_NAME, OPENCODE_ARCHITECT_TOOL_NAME, ARCHITECT_GRAPH_SEARCH_TOOL_NAME } from "./tool-names.ts";
import { readGraphPropositions, searchGraph } from "./graph-context.ts";

/** Stable definition id: conversations reference it across activations. */
export const ARCHITECT_DEFINITION_ID = "path-architect";
/** Cap on one `read_uploaded_source_chunk` response, in UTF-16 code units. */
export const MAX_SOURCE_CHUNK_CHARS = 20_000;
export const DEFAULT_SOURCE_CHUNK_CHARS = 12_000;
/** A long-running design conversation needs room, but is never unbounded. */
export const ARCHITECT_MAX_TURNS = 40;

export interface ArchitectAgentOptions {
  readonly store: LearningPathStore;
  /** The most recent Architect conversation opened in this activation; the tool
   * receives no conversation identity, so the backend records it on create/send. */
  readonly activeChatId: () => string | null;
  /** Backend hook for `ctx.events.emit` after a successful tool write. */
  readonly onPathSaved?: (path: LearningPath, created: boolean) => void;
  /** Optional seam for running OpenCode ACP tasks (defaults to `runOpenCodeAcpTask`). */
  readonly runOpenCodeTask?: (options: OpenCodeRunOptions) => Promise<OpenCodeRunResult>;
  /** Durable background course-ingestion supervisor owned by the backend. */
  readonly courseScraper?: CourseScrapeManager;
  /** Per-course practice corpus store owned by the backend. */
  readonly practiceCorpus?: PracticeCorpusStore;
  /** Backend hook for live practice-corpus notifications after tool writes. */
  readonly onPracticeChanged?: (pathId: string, detail: Record<string, unknown>) => void;
}

export interface ArchitectRegistration {
  readonly definition: PluginAgentDefinition;
  /** Unregister the definition; saved conversations remain. Idempotent. */
  readonly unregister: () => void;
}

const objectSchema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> => ({
  type: "object",
  properties,
  required: [...required],
  additionalProperties: false,
});

const textResult = <T>(value: T, text: string): AgentToolResult<T> => ({
  content: [{ type: "text", text }],
  details: value,
});

const errorResult = (message: string): AgentToolResult<{ error: string }> => ({
  content: [{ type: "text", text: `Error: ${message}` }],
  details: { error: message },
  isError: true,
});

function readObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object argument.");
  }
  return value as Record<string, unknown>;
}

function assertLive(ctx: PluginBackendContext, signal: AbortSignal | undefined): void {
  if (ctx.signal.aborted || signal?.aborted) {
    throw new Error("The Learning Path plugin is shutting down; no change was made.");
  }
}

export function toModelSpec(model: ArchitectModelConfig): PluginModelSpec {
  return {
    provider: model.provider,
    id: model.id,
    ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
  };
}

function sourceSummary(source: UploadedSourceReference): Record<string, unknown> {
  return {
    sourceId: source.sourceId,
    name: source.name,
    byteSize: source.byteSize,
    uploadedAt: source.uploadedAt,
    sha256: source.sha256,
  };
}

/** `list_uploaded_sources`: metadata only, so the conversation stays bounded. */
function listUploadedSourcesTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "list_uploaded_sources",
    description:
      "List the learner's uploaded sources (Markdown converted from their PDFs or UTF-8 files). " +
      "Returns sourceId, name, byteSize and uploadedAt for each; use read_uploaded_source_chunk " +
      "to read the text. An empty list means the learner has not uploaded a corpus yet.",
    parameters: objectSchema({}),
    execute: async (_toolCallId, _params, signal) => {
      assertLive(ctx, signal);
      const sources = options.store.sources();
      return textResult(
        { sources: sources.map(sourceSummary) },
        JSON.stringify({ sources: sources.map(sourceSummary) }),
      );
    },
  };
}

/** `read_uploaded_source_chunk`: bounded character windows, never the whole book. */
function readUploadedSourceChunkTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "read_uploaded_source_chunk",
    description:
      "Read one bounded chunk of an uploaded source by sourceId. Offsets count UTF-16 characters. " +
      `Returns text, chunkStart, chunkEnd, totalCharacters and nextOffset (null at the end); ` +
      `pass nextOffset as offset to continue. At most ${MAX_SOURCE_CHUNK_CHARS} characters per call.`,
    parameters: objectSchema(
      {
        sourceId: { type: "string", description: "The sourceId from list_uploaded_sources." },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset to start at; defaults to 0.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SOURCE_CHUNK_CHARS,
          description: `Maximum characters to return; defaults to ${DEFAULT_SOURCE_CHUNK_CHARS}.`,
        },
      },
      ["sourceId"],
    ),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      try {
        const params = readObject(rawParams);
        if (typeof params.sourceId !== "string") throw new Error("sourceId must be a UUID string.");
        const offset = params.offset ?? 0;
        const limit = params.limit ?? DEFAULT_SOURCE_CHUNK_CHARS;
        if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
          throw new Error("offset must be a non-negative integer.");
        }
        if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_SOURCE_CHUNK_CHARS) {
          throw new Error(`limit must be an integer between 1 and ${MAX_SOURCE_CHUNK_CHARS}.`);
        }
        const markdown = options.store.readSource(params.sourceId);
        if (markdown === null) {
          const known = options.store
            .sources()
            .map((source) => `${source.sourceId} (${source.name})`)
            .join(", ");
          throw new Error(
            `Unknown uploaded source "${params.sourceId}". Known sources: ${known || "none"}.`,
          );
        }
        const start = Math.min(offset as number, markdown.length);
        const end = Math.min(start + (limit as number), markdown.length);
        const name =
          options.store.sources().find((source) => source.sourceId === params.sourceId)?.name ??
          `${params.sourceId}.md`;
        const result = {
          sourceId: params.sourceId,
          name,
          chunkStart: start,
          chunkEnd: end,
          totalCharacters: markdown.length,
          nextOffset: end < markdown.length ? end : null,
          text: markdown.slice(start, end),
        };
        return textResult(result, JSON.stringify(result));
      } catch (error) {
        // Bad arguments and unknown ids are model-correctable, not crashes.
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** Give the model a concrete, shallow draft contract rather than asking it to
 * serialize the entire persisted LearningPath (timestamps, state and empty arrays).
 * The same tool accepts full paths for backwards-compatible refinement. */
const sourceAnchorSchema = objectSchema({
  reference: { type: "string", description: "Exact title of a source in sourceSpine." },
  chapter: { type: "string" }, section: { type: "string" }, pages: { type: "string" },
}, ["reference"]);
const SERVER_OWNED = "Server-owned learner state: ignored for existing nodes, omit for new nodes.";
const nodeDraftSchema = objectSchema({
  id: { type: "string", description: "Only for refinement: existing node id from get_learning_path. New node ids are server-generated." },
  type: { type: "string", enum: NODE_TYPES },
  title: { type: "string" }, goal: { type: "string" },
  sourceAnchor: sourceAnchorSchema,
  lightPreReading: { type: "string" },
  artifactConfig: objectSchema({
    type: { type: "string", enum: ARTIFACT_TYPES }, instructions: { type: "string" },
  }, ["type"]),
  artifactNote: { type: "string" },
  interleavesNodeIds: { type: "array", items: { type: "string" }, description: "Optional; defaults to the two preceding nodes for new nodes." },
  progression: { type: "string", enum: PROGRESSION_STATES, description: SERVER_OWNED },
  childSessions: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
  errors: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
  pivotSuggestions: { type: "array", items: { type: "object", additionalProperties: true }, description: SERVER_OWNED },
}, ["type", "title", "goal", "sourceAnchor"]);
const moduleDraftSchema = objectSchema({
  id: { type: "string", description: "Only for refinement: existing module id from get_learning_path." },
  title: { type: "string" }, goal: { type: "string" },
  nodes: { type: "array", minItems: 1, items: nodeDraftSchema },
}, ["title", "nodes"]);
const sourceSpineSchema = objectSchema({
  mode: { type: "string", enum: ["canonical", "uploaded"] },
  references: { type: "array", minItems: 1, items: objectSchema({
    title: { type: "string" }, kind: { type: "string", enum: ["textbook", "course", "specification"] },
    author: { type: "string" }, edition: { type: "string" },
  }, ["title", "kind"]) },
  sources: { type: "array", minItems: 1, items: objectSchema({
    sourceId: { type: "string" }, name: { type: "string" }, uploadedAt: { type: "string" },
    byteSize: { type: "integer" }, sha256: { type: "string" },
  }, ["sourceId", "name", "uploadedAt"]) },
  supplements: { type: "array", items: { type: "object", additionalProperties: true } },
}, ["mode"]);

/** A model-correctable problem with a draft; reported to the model, never thrown out of the tool. */
class DraftError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Heal common weak-model argument shapes before schema validation: a single
 * `{ path }` wrapper, and nested `modules`/`sourceSpine` sent as JSON strings.
 * Well-formed arguments are returned unchanged (same reference). */
export function normalizeDraftArguments(args: unknown): unknown {
  if (!isRecord(args)) return args;
  let value = args;
  if (value.id === undefined && value.title === undefined && isRecord(value.path)) value = value.path;
  let healed: Record<string, unknown> | null = null;
  for (const key of ["modules", "sourceSpine"] as const) {
    const raw = value[key];
    if (typeof raw !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (key === "modules" ? Array.isArray(parsed) : isRecord(parsed)) {
        healed ??= { ...value };
        healed[key] = parsed;
      }
    } catch {
      // Unhealable: leave it for validation to reject with a precise message.
    }
  }
  return healed ?? value;
}

/** The Architect's view of a path's node-linked workspace material: kind and
 * title only, plus the sourceId of source items so the existing chunked
 * `read_uploaded_source_chunk` tool reads them. Content never leaves the store
 * through this listing — the Architect gains no whole-document read. */
function workspaceOutline(store: LearningPathStore, pathId: string): Record<string, unknown> | null {
  const items = (store.workspace(pathId)?.items ?? []).filter((item) =>
    item.links.some((link) => link.to !== "space"),
  );
  if (items.length === 0) return null;
  return {
    items: items.map((item) => ({
      kind: item.kind,
      title: item.title,
      ...(item.sourceId === undefined ? {} : { sourceId: item.sourceId }),
      linkedTo: item.links.filter((link) => link.to !== "space").map((link) => link.to),
    })),
  };
}

/** Compact, id-bearing view of a path: exactly what refinement must echo back. */
function pathOutline(path: LearningPath): Record<string, unknown> {
  return {
    id: path.id,
    title: path.title,
    goal: path.goal,
    sourceSpine: path.sourceSpine,
    ...(path.artifactDefault ? { artifactDefault: path.artifactDefault } : {}),
    modules: path.modules.map((module) => ({
      id: module.id,
      title: module.title,
      ...(module.goal === undefined ? {} : { goal: module.goal }),
      nodes: module.nodes.map((node) => ({
        id: node.id,
        type: node.type,
        title: node.title,
        goal: node.goal,
        sourceAnchor: node.sourceAnchor,
        ...(node.lightPreReading === undefined ? {} : { lightPreReading: node.lightPreReading }),
        ...(node.artifactConfig ? { artifactConfig: node.artifactConfig } : {}),
        interleavesNodeIds: node.interleavesNodeIds,
        progression: node.progression,
      })),
    })),
  };
}

function explicitRemovalIds(args: Record<string, unknown>, key: "removeModuleIds" | "removeNodeIds"): Set<string> {
  const raw = args[key];
  if (raw === undefined) return new Set<string>();
  if (!Array.isArray(raw)) throw new DraftError(`${key} must be an array of existing ids; nothing was written.`);
  const ids = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
      throw new DraftError(`${key} must contain only non-empty id strings; nothing was written.`);
    }
    if (ids.has(value)) throw new DraftError(`${key} repeats id "${value}"; nothing was written.`);
    ids.add(value);
  }
  return ids;
}

/** Complete the server-owned fields without changing existing learner state on refinement. */
function completeDraft(args: Record<string, unknown>, existing: LearningPath | null, chatId: string): Record<string, unknown> {
  const modules = args.modules;
  if (!Array.isArray(modules)) return { ...args, id: args.id ?? randomUUID(), architectChatId: chatId };
  const removeModuleIds = explicitRemovalIds(args, "removeModuleIds");
  const removeNodeIds = explicitRemovalIds(args, "removeNodeIds");
  const previousNodes = new Map(existing?.modules.flatMap(module => module.nodes.map(node => [node.id, node] as const)) ?? []);
  const previousModules = new Map(existing?.modules.map(module => [module.id, module] as const) ?? []);
  const preceding: string[] = [];
  if (!existing && (removeModuleIds.size > 0 || removeNodeIds.size > 0)) {
    throw new DraftError("removeModuleIds/removeNodeIds can only refine an existing path; nothing was written.");
  }
  if (existing) {
    for (const id of removeModuleIds) {
      if (!previousModules.has(id)) throw new DraftError(`removeModuleIds contains unknown module id "${id}"; nothing was written.`);
    }
    for (const id of removeNodeIds) {
      if (!previousNodes.has(id)) throw new DraftError(`removeNodeIds contains unknown node id "${id}"; nothing was written.`);
    }
    const suppliedModules = new Set(modules.map(module => isRecord(module) ? module.id : undefined));
    const suppliedNodes = new Set(modules.flatMap(module => isRecord(module) && Array.isArray(module.nodes) ? module.nodes.map((node: { id?: unknown }) => isRecord(node) ? node.id : undefined) : []));
    for (const id of removeModuleIds) {
      if (suppliedModules.has(id)) {
        throw new DraftError(`Module "${id}" is both supplied and listed in removeModuleIds; nothing was written.`);
      }
    }
    for (const id of removeNodeIds) {
      if (suppliedNodes.has(id)) {
        throw new DraftError(`Node "${id}" is both supplied and listed in removeNodeIds; nothing was written.`);
      }
    }
    const ownerByNode = new Map(existing.modules.flatMap(module => module.nodes.map(node => [node.id, module.id] as const)));
    const missingModules = existing.modules.map(module => module.id).filter(id => !suppliedModules.has(id) && !removeModuleIds.has(id));
    const missingNodes = [...previousNodes.keys()].filter((id) => {
      if (suppliedNodes.has(id) || removeNodeIds.has(id)) return false;
      const owner = ownerByNode.get(id);
      return owner === undefined || !removeModuleIds.has(owner);
    });
    if (missingModules.length > 0 || missingNodes.length > 0) {
      throw new DraftError(
        "Refinement must include every existing module and node id unless it is explicitly listed in removeModuleIds/removeNodeIds; nothing was written. " +
          (missingModules.length > 0 ? `Missing module ids: ${missingModules.join(", ")}. ` : "") +
          (missingNodes.length > 0 ? `Missing node ids: ${missingNodes.join(", ")}. ` : "") +
          `Call get_learning_path with id "${existing.id}" for the current outline.`,
      );
    }
  }
  const deletedNodeIds = new Set(removeNodeIds);
  if (existing) {
    const suppliedNodeIds = new Set(modules.flatMap(module => isRecord(module) && Array.isArray(module.nodes) ? module.nodes.map((node: { id?: unknown }) => isRecord(node) && typeof node.id === "string" ? node.id : undefined) : []));
    for (const module of existing.modules) {
      if (!removeModuleIds.has(module.id)) continue;
      for (const node of module.nodes) {
        if (!suppliedNodeIds.has(node.id)) deletedNodeIds.add(node.id);
      }
    }
  }
  const keptModules = modules
    .filter((rawModule) => !(isRecord(rawModule) && typeof rawModule.id === "string" && removeModuleIds.has(rawModule.id)))
    .map((rawModule) => {
      if (!isRecord(rawModule) || !Array.isArray(rawModule.nodes)) return rawModule;
      return {
        ...rawModule,
        nodes: rawModule.nodes.filter((rawNode: unknown) =>
          !(isRecord(rawNode) && typeof rawNode.id === "string" && deletedNodeIds.has(rawNode.id))),
      };
    });
  const { removeModuleIds: _removeModuleIds, removeNodeIds: _removeNodeIds, ...draftFields } = args;
  return {
    // Path-level preferences the draft does not mention survive refinement.
    ...(existing && existing.artifactDefault !== undefined ? { artifactDefault: existing.artifactDefault } : {}),
    ...draftFields,
    id: args.id ?? randomUUID(),
    architectChatId: chatId,
    modules: keptModules.map((rawModule) => {
      if (!isRecord(rawModule)) return rawModule;
      const module = rawModule;
      const old = typeof module.id === "string" ? previousModules.get(module.id) : undefined;
      return {
        ...old, ...module, id: module.id ?? randomUUID(),
        nodes: Array.isArray(module.nodes) ? module.nodes.map((rawNode) => {
          if (!isRecord(rawNode)) return rawNode;
          const node = rawNode;
          const oldNode = typeof node.id === "string" ? previousNodes.get(node.id) : undefined;
          const id = node.id ?? randomUUID();
          const rawInterleaves = node.interleavesNodeIds ?? oldNode?.interleavesNodeIds ?? preceding.slice(-2);
          const interleavesNodeIds = Array.isArray(rawInterleaves)
            ? rawInterleaves.filter((target) => typeof target !== "string" || !deletedNodeIds.has(target))
            : rawInterleaves;
          const rawPivots = oldNode?.pivotSuggestions ?? node.pivotSuggestions ?? [];
          const pivotSuggestions = Array.isArray(rawPivots)
            ? rawPivots.map((pivot) => {
                if (!isRecord(pivot) || typeof pivot.insertedNodeId !== "string" || !deletedNodeIds.has(pivot.insertedNodeId)) return pivot;
                const { insertedNodeId: _insertedNodeId, ...rest } = pivot;
                return rest;
              })
            : rawPivots;
          // Learner state belongs to the store once a node exists: progress, child-chat
          // links, errors and pivots recorded since the model last looked must survive.
          const complete = {
            ...oldNode, ...node, id,
            progression: oldNode?.progression ?? node.progression ?? "unstarted",
            interleavesNodeIds,
            childSessions: oldNode?.childSessions ?? node.childSessions ?? [],
            errors: oldNode?.errors ?? node.errors ?? [],
            pivotSuggestions,
          };
          preceding.push(id as string);
          return complete;
        }) : module.nodes,
      };
    }),
  };
}

/** `get_learning_path`: the id-bearing outline the Architect needs to refine a path. */
function getLearningPathTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "get_learning_path",
    description:
      "Read the current outline of a learning path, including path, module and node ids. " +
      "Call this before refining a path: save_learning_path must echo every existing module and node id unless it is explicitly removed. " +
      "The outline lists the learner's node-linked workspace material by kind and title only; read a " +
      "source item with read_uploaded_source_chunk using its sourceId. " +
      "Without id, returns the path most recently saved by this conversation, or the list of paths.",
    parameters: objectSchema({
      id: { type: "string", description: "Path id; omit for this conversation's path." },
    }),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const params = isRecord(rawParams) ? rawParams : {};
      const chatId = options.activeChatId();
      let path: LearningPath | null = null;
      if (typeof params.id === "string") {
        path = options.store.path(params.id);
      } else if (chatId) {
        path = options.store
          .paths()
          .filter((candidate) => candidate.architectChatId === chatId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null;
      }
      if (!path) {
        const known = options.store.paths().map((candidate) => ({ id: candidate.id, title: candidate.title }));
        if (typeof params.id === "string") {
          return errorResult(`Unknown learning path "${params.id}". Known paths: ${JSON.stringify(known)}`);
        }
        return textResult({ paths: known }, JSON.stringify({ paths: known }));
      }
      const workspace = workspaceOutline(options.store, path.id);
      const outline = { ...pathOutline(path), ...(workspace === null ? {} : { workspace }) };
      return textResult({ path: outline }, JSON.stringify(outline));
    },
  };
}

/** `save_learning_path`: validate, link to the conversation, persist atomically. */
function saveLearningPathTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
  jsonInput = false,
): PluginAgentTool {
  return {
    name: jsonInput ? "save_learning_path_json" : "save_learning_path",
    description: jsonInput
      ? "Fallback if the structured tool cannot transmit nested arrays. Pass ONE valid JSON object as " +
        "the draftJson string (not XML/DSML tags or prose). The server parses and validates it, " +
        "adds ids, timestamps and node state, then saves atomically."
      : "Save a path draft. Supply title, goal, sourceSpine and modules with semantic node " +
        "fields (type, title, goal, sourceAnchor OBJECT). The server adds ids, timestamps, " +
        "unstarted progression, empty state arrays and interleaving with preceding nodes. " +
        "For refinement call get_learning_path first and include the existing path, module and node ids unless " +
        "they are explicitly listed in removeModuleIds/removeNodeIds. Explicit removal deletes that node history; " +
        "references to removed nodes are cleaned automatically. Learner state on remaining nodes is always preserved. " +
        "Do not emit XML tags, a JSON string or prose. Invalid drafts are rejected without writing.",
    parameters: jsonInput ? objectSchema({
      draftJson: { type: "string", description: "JSON object with title, goal, sourceSpine and modules; no markup or code fences." },
    }, ["draftJson"]) : objectSchema({
      id: { type: "string", description: "Only for refinement: the existing path id." },
      title: { type: "string" }, goal: { type: "string" },
      sourceSpine: sourceSpineSchema,
      modules: { type: "array", minItems: 1, items: moduleDraftSchema },
      createdAt: { type: "string", description: "Optional legacy field; the server supplies this for new drafts." },
      updatedAt: { type: "string", description: "Optional legacy field; the server always updates this." },
      architectChatId: { type: "string", description: "Optional legacy field; the server links the active conversation." },
      artifactDefault: { type: "string", enum: ARTIFACT_TYPES },
      removeModuleIds: { type: "array", maxItems: 200, items: { type: "string" }, description: "Only for refinement: existing module ids to remove explicitly." },
      removeNodeIds: { type: "array", maxItems: 500, items: { type: "string" }, description: "Only for refinement: existing node ids to remove explicitly." },
    }, ["title", "goal", "sourceSpine", "modules"]),
    // Runs before schema validation, so string-encoded nested values are healed
    // instead of failing validation before `execute` can explain anything.
    ...(jsonInput ? {} : { prepareArguments: (args: unknown) => normalizeDraftArguments(args) as never }),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const chatId = options.activeChatId();
      if (!chatId) {
        return errorResult(
          "No active Architect conversation. Open or create an Architect conversation before saving a path.",
        );
      }
      let parsed: LearningPath;
      try {
        let args = readObject(rawParams);
        if (jsonInput) {
          if (typeof args.draftJson !== "string" || args.draftJson.length > 200_000) {
            return errorResult("draftJson must be a JSON string of at most 200000 characters.");
          }
          try {
            args = readObject(JSON.parse(args.draftJson));
          } catch {
            return errorResult("draftJson must contain one valid JSON object (no code fences or tool-call tags).");
          }
        }
        // The same healing as prepareArguments: a `{ path }` wrapper or string-encoded nesting.
        args = readObject(normalizeDraftArguments(args));
        const existing = typeof args.id === "string" ? options.store.path(args.id) : null;
        const candidate = completeDraft(args, existing, chatId);
        const now = new Date().toISOString();
        // The store, not the model, owns identity and modification time.
        candidate.createdAt = existing?.createdAt ?? candidate.createdAt ?? now;
        candidate.updatedAt = now;
        candidate.architectChatId = chatId;
        parsed = parseLearningPath(candidate);
        for (const source of uploadedSources(parsed)) {
          if (options.store.readSource(source.sourceId) === null) {
            return errorResult(
              `Source spine references uploaded source "${source.sourceId}" (${source.name}), which is not stored. ` +
                "Call list_uploaded_sources and use a real sourceId.",
            );
          }
        }
        assertLive(ctx, signal);
      } catch (error) {
        if (error instanceof DomainValidationError) {
          const issues = error.issues
            .slice(0, 12)
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ");
          return errorResult(`Learning path rejected; nothing was written. ${issues}`);
        }
        if (error instanceof StoreError) return errorResult(error.message);
        if (error instanceof DraftError) return errorResult(error.message);
        throw error;
      }

      const created = options.store.path(parsed.id) === null;
      const saved = options.store.savePath(parsed);
      options.onPathSaved?.(saved, created);
      const nodes = saved.modules.reduce((total, module) => total + module.nodes.length, 0);
      return textResult(
        {
          pathId: saved.id,
          title: saved.title,
          created,
          modules: saved.modules.length,
          nodes,
          updatedAt: saved.updatedAt,
        },
        // The outline carries the server-generated ids the Architect needs to refine later.
        `${created ? "Created" : "Updated"} learning path "${saved.title}" (${saved.id}) with ` +
          `${saved.modules.length} module(s) and ${nodes} node(s). Outline with ids: ` +
          JSON.stringify({
            id: saved.id,
            modules: saved.modules.map((module) => ({
              id: module.id,
              title: module.title,
              nodes: module.nodes.map((node) => ({ id: node.id, title: node.title })),
            })),
          }),
      );
    },
  };
}

function uploadedSources(path: LearningPath): readonly UploadedSourceReference[] {
  if (path.sourceSpine.mode === "uploaded") return path.sourceSpine.sources;
  return path.sourceSpine.supplements ?? [];
}

/** `start_course_scrape`: acknowledge a durable background course ingestion.
 * The bulk crawl is deliberately not delegated through ordinary chat text: the
 * supervisor owns restart/cancel/import and OpenCode owns the crawl workspace. */
function startCourseScrapeTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: COURSE_SCRAPE_ARCHITECT_TOOL_NAME,
    description:
      "Start a durable background full-course scrape/deep-read using OpenCode. Supply exactly one of url or sourceId. " +
      "Use automatically before roadmap creation when the learner provides a course URL or presents an uploaded PDF/text as the course corpus. " +
      "Returns immediately with a job id; do not wait synchronously or draft the final path until the background completion message arrives.",
    parameters: objectSchema({
      url: {
        type: "string",
        maxLength: 2_000,
        description: "Public http(s) course URL to scrape recursively, including course-local subpages and depth-1 external links.",
      },
      sourceId: {
        type: "string",
        maxLength: 200,
        description: "Uploaded sourceId to deep-read and split as a course corpus; use list_uploaded_sources for real ids.",
      },
      focus: {
        type: "string",
        maxLength: 4_000,
        description: "Optional learner goal/background relevance notes for the scrape; never use it to omit required course material.",
      },
    }),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      if (!options.courseScraper) return errorResult("Course scraping is not available in this activation.");
      const chatId = options.activeChatId();
      if (!chatId) return errorResult("No active Architect conversation is associated with this scrape request.");
      try {
        const params = readObject(rawParams);
        const url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : undefined;
        const sourceId = typeof params.sourceId === "string" && params.sourceId.trim() ? params.sourceId.trim() : undefined;
        const focus = typeof params.focus === "string" && params.focus.trim() ? params.focus.trim() : undefined;
        const started = options.courseScraper.start({
          architectChatId: chatId,
          ...(url === undefined ? {} : { url }),
          ...(sourceId === undefined ? {} : { sourceId }),
          ...(focus === undefined ? {} : { focus }),
        });
        const result = {
          jobId: started.job.id,
          status: started.job.status,
          deduplicated: started.deduplicated,
          input: started.job.input,
        };
        return textResult(
          result,
          `Course scrape ${started.deduplicated ? "already running" : "started"} in the background (job ${started.job.id}). ` +
            "Do not finalize the learning path yet. You may discuss the learner's goal or gather missing context, but wait for the completion/failure notification before source-grounded roadmap design.",
        );
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

function readPracticeTargetInput(value: unknown): PracticeTarget {
  const record = readObject(value);
  if (record.scope === "node") {
    if (typeof record.nodeId !== "string" || !record.nodeId.trim()) throw new Error("target.nodeId must be a non-empty string.");
    return { scope: "node", nodeId: record.nodeId.trim() };
  }
  if (record.scope === "module") {
    if (typeof record.moduleId !== "string" || !record.moduleId.trim()) throw new Error("target.moduleId must be a non-empty string.");
    if (typeof record.checkpointNodeId !== "string" || !record.checkpointNodeId.trim()) {
      throw new Error("target.checkpointNodeId must be a non-empty string.");
    }
    return { scope: "module", moduleId: record.moduleId.trim(), checkpointNodeId: record.checkpointNodeId.trim() };
  }
  throw new Error('target.scope must be "node" or "module".');
}

function practiceExtractionOrError(options: ArchitectAgentOptions, jobId: string) {
  if (!options.courseScraper) throw new Error("Course scraping is not available in this activation.");
  return options.courseScraper.practiceExtraction(jobId);
}

function boundedMetadataText(value: string): string {
  return value.length <= 240 ? value : `${value.slice(0, 240)}…`;
}

function boundedMetadataList(values: readonly string[] | undefined, limit = 3): readonly string[] | undefined {
  return values?.slice(0, limit).map(boundedMetadataText);
}

function practiceSetMetadata(extraction: ReturnType<CourseScrapeManager["practiceExtraction"]>["extraction"]) {
  return extraction.sets.map((set) => ({
    setId: set.id,
    title: set.title,
    kind: set.kind,
    ...(set.sectionLabel === undefined ? {} : { sectionLabel: set.sectionLabel }),
    problemCount: set.problems.length,
    problemLabels: set.problems.slice(0, 12).map((problem) => problem.label),
    provenance: boundedMetadataList(set.provenance) ?? [],
    provenanceOmitted: Math.max(0, set.provenance.length - 3),
    ...(set.sourceUrls === undefined ? {} : {
      sourceUrls: boundedMetadataList(set.sourceUrls) ?? [],
      sourceUrlsOmitted: Math.max(0, set.sourceUrls.length - 3),
    }),
  }));
}

/** `list_course_scrape_practice_sets`: bounded extraction metadata for explicit mapping. */
function listCourseScrapePracticeSetsTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "list_course_scrape_practice_sets",
    description:
      "List the structured practice/assignment/exam sets extracted by a completed course scrape. " +
      "Returns bounded metadata only: set ids, titles, kinds, section labels, problem counts and provenance. " +
      "Use these exact set ids when attaching the corpus after saving the learning path.",
    parameters: objectSchema({
      jobId: { type: "string", maxLength: 200, description: "The course scrape job id from start_course_scrape or its completion message." },
    }, ["jobId"]),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      try {
        const params = readObject(rawParams);
        if (typeof params.jobId !== "string" || !params.jobId.trim()) throw new Error("jobId must be a non-empty string.");
        const extraction = practiceExtractionOrError(options, params.jobId.trim()).extraction;
        const result = { jobId: params.jobId.trim(), setCount: extraction.sets.length, problemCount: extraction.problemCount, sets: practiceSetMetadata(extraction) };
        return textResult(result, JSON.stringify(result));
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

function validateMappingsAgainstPath(
  options: ArchitectAgentOptions,
  pathId: string,
  mappings: readonly { readonly setId: string; readonly target: PracticeTarget }[],
  kinds: ReadonlyMap<string, PracticeSetKind>,
): LearningPath {
  const path = options.store.path(pathId);
  if (!path) throw new Error(`Unknown learning path: ${pathId}`);
  for (const mapping of mappings) {
    const kind = kinds.get(mapping.setId);
    if (!kind) continue;
    const problem = practiceSetTargetError(path, kind, mapping.target);
    if (problem) throw new Error(`Practice set ${mapping.setId}: ${problem}`);
  }
  return path;
}

function readMappingsInput(value: unknown): readonly { readonly setId: string; readonly target: PracticeTarget }[] {
  if (!Array.isArray(value)) throw new Error("mappings must be an array.");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const record = readObject(entry);
    if (typeof record.setId !== "string" || !record.setId.trim()) throw new Error(`mappings[${index}].setId must be a non-empty string.`);
    const setId = record.setId.trim();
    if (seen.has(setId)) throw new Error(`mappings duplicates setId "${setId}".`);
    seen.add(setId);
    return { setId, target: readPracticeTargetInput(record.target) };
  });
}

/** `attach_course_practice_corpus`: copy validated extraction into one saved course. */
function attachCoursePracticeCorpusTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "attach_course_practice_corpus",
    description:
      "Attach the structured practice corpus from a completed scrape to a saved learning path. " +
      "Call save_learning_path first so real module/node ids exist, then map every extracted set explicitly. " +
      "Normal practice maps to a node; assignments/exams/mixed checks map to a module plus a checkpoint node inside it.",
    parameters: objectSchema({
      pathId: { type: "string", maxLength: 128 },
      jobId: { type: "string", maxLength: 200 },
      mappings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            setId: { type: "string" },
            target: {
              type: "object",
              properties: {
                scope: { type: "string", enum: ["node", "module"] },
                nodeId: { type: "string" },
                moduleId: { type: "string" },
                checkpointNodeId: { type: "string" },
              },
              required: ["scope"],
              additionalProperties: false,
            },
          },
          required: ["setId", "target"],
          additionalProperties: false,
        },
      },
    }, ["pathId", "jobId", "mappings"]),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      if (!options.practiceCorpus) return errorResult("Practice corpus storage is not available in this activation.");
      try {
        const params = readObject(rawParams);
        if (typeof params.pathId !== "string" || !params.pathId.trim()) throw new Error("pathId must be a non-empty string.");
        if (typeof params.jobId !== "string" || !params.jobId.trim()) throw new Error("jobId must be a non-empty string.");
        const pathId = params.pathId.trim();
        const jobId = params.jobId.trim();
        const mappings = readMappingsInput(params.mappings);
        const extractionResult = practiceExtractionOrError(options, jobId);
        validateMappingsAgainstPath(
          options,
          pathId,
          mappings,
          new Map(extractionResult.extraction.sets.map((set) => [set.id, set.kind] as const)),
        );
        const corpus = options.practiceCorpus.attachFromScrape({
          pathId,
          scrapeJobId: jobId,
          extractionRoot: extractionResult.root,
          extraction: extractionResult.extraction,
          mappings,
        });
        options.onPracticeChanged?.(pathId, { jobId, attached: true });
        const extractedIds = new Set(extractionResult.extraction.sets.map((set) => set.id));
        const attachedSets = corpus.sets.filter((set) =>
          set.origin.scrapeJobId === jobId && extractedIds.has(set.origin.extractionSetId));
        const result = {
          pathId,
          jobId,
          setCount: attachedSets.length,
          problemCount: attachedSets.reduce((total, set) => total + set.problems.length, 0),
          sets: attachedSets.map((set) => ({ corpusSetId: set.id, extractionSetId: set.origin.extractionSetId, title: set.title, kind: set.kind, problemCount: set.problems.length })),
        };
        return textResult(result, `Attached ${result.problemCount} structured practice problem(s) in ${result.setCount} set(s) to learning path ${pathId}. ` + JSON.stringify(result));
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** `remap_course_practice_set`: preserve progress while moving a set after refinement. */
function remapCoursePracticeSetTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: "remap_course_practice_set",
    description:
      "Remap one existing course practice set to a valid node, or to a module plus checkpoint node, without losing learner progress. " +
      "Use after roadmap refinement when a set became unmapped.",
    parameters: objectSchema({
      pathId: { type: "string", maxLength: 128 },
      setId: { type: "string", maxLength: 200 },
      target: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["node", "module"] },
          nodeId: { type: "string" },
          moduleId: { type: "string" },
          checkpointNodeId: { type: "string" },
        },
        required: ["scope"],
        additionalProperties: false,
      },
    }, ["pathId", "setId", "target"]),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      if (!options.practiceCorpus) return errorResult("Practice corpus storage is not available in this activation.");
      try {
        const params = readObject(rawParams);
        if (typeof params.pathId !== "string" || !params.pathId.trim()) throw new Error("pathId must be a non-empty string.");
        if (typeof params.setId !== "string" || !params.setId.trim()) throw new Error("setId must be a non-empty string.");
        const pathId = params.pathId.trim();
        const setId = params.setId.trim();
        const target = readPracticeTargetInput(params.target);
        const existingSet = options.practiceCorpus.get(pathId)?.sets.find((candidate) => candidate.id === setId);
        validateMappingsAgainstPath(
          options,
          pathId,
          [{ setId, target }],
          new Map(existingSet ? [[setId, existingSet.kind] as const] : []),
        );
        const corpus = options.practiceCorpus.updateSetTarget({ pathId, setId, target });
        options.onPracticeChanged?.(pathId, { setId, remapped: true });
        const set = corpus.sets.find((candidate) => candidate.id === setId);
        const result = { pathId, setId, target, title: set?.title ?? null };
        return textResult(result, `Remapped practice set ${setId}. ` + JSON.stringify(result));
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** `search_prior_learning`: search the knowledge graph for what the learner has
 * already encountered across all sessions and paths. Helps the Architect avoid
 * re-teaching known material and build on prior knowledge when designing or
 * refining a path. Read-only; never writes to the graph. */
function searchPriorLearningTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: ARCHITECT_GRAPH_SEARCH_TOOL_NAME,
    description:
      "Search the learner's knowledge graph for propositions from prior sessions and paths. " +
      "Use when designing or refining a path to discover what the learner already knows, " +
      "avoid re-teaching mastered material, and identify prerequisite gaps. " +
      "Returns matching propositions with their statements and provenance (which sessions touched them). " +
      "Graph presence is not mastery — treat results as hints to verify with the learner, not facts.",
    parameters: objectSchema(
      {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 2_000,
          description: "What to search for — a topic, concept, skill, or question (e.g. 'eigenvalues', 'recursion base cases', 'what does the learner know about integrals').",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: 20,
          description: "Maximum results to return (default 5, max 20).",
        },
      },
      ["query"],
    ),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      try {
        const params = readObject(rawParams);
        if (typeof params.query !== "string" || params.query.trim().length === 0) {
          throw new Error("query must be a non-empty string.");
        }
        const query = params.query.trim();
        const limit = typeof params.limit === "number" && params.limit >= 1 && params.limit <= 20
          ? Math.floor(params.limit)
          : 5;

        const propositions = readGraphPropositions(ctx);
        if (propositions.length === 0) {
          return textResult(
            { results: [], message: "The knowledge graph is empty or unavailable." },
            "The knowledge graph is empty or unavailable. No prior learning recorded yet.",
          );
        }

        // Search without excluding any chat — the Architect benefits from seeing
        // everything, including the current conversation's contributions.
        const entries = searchGraph(query, propositions);
        const limited = entries.slice(0, limit);

        // Enrich with provenance: which sessions touched each proposition.
        const results = limited.map((entry) => {
          const node = propositions.find((p) => p.id === entry.id);
          const provenance = node && Array.isArray(node.provenance)
            ? node.provenance.slice(0, 10).map((point) => ({
                chatId: typeof point?.chatId === "string" ? point.chatId.slice(0, 128) : "",
                messageId: typeof point?.messageId === "string" ? point.messageId.slice(0, 128) : "",
              }))
            : [];
          const aliases = node && Array.isArray(node.aliases)
            ? node.aliases.slice(0, 5).filter((a): a is string => typeof a === "string").map((a) => a.slice(0, 128))
            : [];
          return {
            id: entry.id,
            statement: entry.statement,
            aliases,
            provenance,
          };
        });

        return textResult(
          { results, total: propositions.length },
          JSON.stringify({ results, totalPropositions: propositions.length }),
        );
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** `opencode_delegate`: delegate complex research, URL reading, codebase inspection,
 * or command execution to an autonomous OpenCode ACP session when necessary. */
function opencodeDelegateTool(
  ctx: PluginBackendContext,
  options: ArchitectAgentOptions,
): PluginAgentTool {
  return {
    name: OPENCODE_ARCHITECT_TOOL_NAME,
    description:
      "Delegate a complex research or engineering task to an autonomous OpenCode ACP session. " +
      "Use when you need to read web links/URLs, search documentation, inspect a local repository or files, " +
      "or run commands/scripts to verify technical details. Returns sessionId, toolsUsed, and response.",
    parameters: objectSchema(
      {
        task: {
          type: "string",
          minLength: 1,
          maxLength: 20_000,
          description: "Clear objective for OpenCode ACP, including any URLs, paths, or questions to verify.",
        },
        cwd: {
          type: "string",
          maxLength: 500,
          description: "Optional working directory for OpenCode ACP; defaults to the configured workspace/cwd.",
        },
        sessionId: {
          type: "string",
          maxLength: 200,
          description: "Optional OpenCode ACP sessionId from an earlier call to continue in the same session.",
        },
      },
      ["task"],
    ),
    execute: async (_toolCallId, rawParams, signal) => {
      assertLive(ctx, signal);
      const acp = options.store.settings().opencodeAcp;
      if (!acp?.enabled || !acp.enableForArchitect) {
        return errorResult("OpenCode ACP delegation is disabled in Learning Paths Settings.");
      }
      try {
        const params = readObject(rawParams);
        if (typeof params.task !== "string" || params.task.trim().length === 0) {
          throw new Error("task must be a non-empty string.");
        }
        const task = params.task.trim();
        const cwd =
          typeof params.cwd === "string" && params.cwd.trim().length > 0
            ? params.cwd.trim()
            : acp.cwd ?? process.cwd();
        const sessionId =
          typeof params.sessionId === "string" && params.sessionId.trim().length > 0
            ? params.sessionId.trim()
            : undefined;
        const runner = options.runOpenCodeTask ?? runOpenCodeAcpTask;
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await runner({
            prompt: task,
            cwd,
            permissionMode: acp.permissionMode,
            ...(acp.command === undefined ? {} : { command: acp.command }),
            ...(acp.model === undefined ? {} : { model: acp.model }),
            ...(sessionId === undefined ? {} : { sessionId }),
            signal: controller.signal,
          });
          return textResult(result, JSON.stringify(result));
        } finally {
          ctx.signal.removeEventListener("abort", onAbort);
          signal?.removeEventListener("abort", onAbort);
        }
      } catch (error) {
        if (error instanceof Error) return errorResult(error.message);
        throw error;
      }
    },
  };
}

/** Build the definition the host registers; exposed for lifecycle assertions. */
export function buildArchitectDefinition(
  ctx: PluginBackendContext,
  model: ArchitectModelConfig,
  options: ArchitectAgentOptions,
): PluginAgentDefinition {
  const settings = options.store.settings();
  const acpEnabled = Boolean(settings.opencodeAcp?.enabled && settings.opencodeAcp.enableForArchitect);
  return {
    id: ARCHITECT_DEFINITION_ID,
    model: toModelSpec(model),
    instructions: buildArchitectSystemPrompt({ settings }),
    maxTurns: ARCHITECT_MAX_TURNS,
    tools: [
      listUploadedSourcesTool(ctx, options),
      readUploadedSourceChunkTool(ctx, options),
      getLearningPathTool(ctx, options),
      saveLearningPathTool(ctx, options),
      saveLearningPathTool(ctx, options, true),
      searchPriorLearningTool(ctx, options),
      ...(acpEnabled
        ? [
            startCourseScrapeTool(ctx, options),
            listCourseScrapePracticeSetsTool(ctx, options),
            attachCoursePracticeCorpusTool(ctx, options),
            remapCoursePracticeSetTool(ctx, options),
            opencodeDelegateTool(ctx, options),
          ]
        : []),
    ],
  };
}

/** Register the Path Architect for one activation. Throws on an invalid definition. */
export function registerArchitect(
  ctx: PluginBackendContext,
  model: ArchitectModelConfig,
  options: ArchitectAgentOptions,
): ArchitectRegistration {
  const definition = buildArchitectDefinition(ctx, model, options);
  const unregister = ctx.agents.register(definition);
  return { definition, unregister };
}
