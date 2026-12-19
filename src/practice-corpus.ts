/** Per-course structured practice corpora.
 *
 * This module is the deep storage seam for real practice rows: extraction
 * copying, path safety, atomic corpus writes, worksheet rendering, asset
 * inlining, learning-state updates and deletion cleanup live here. Callers see
 * metadata and rendered problem views, not storage layout details.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LearningPath } from "./domain.ts";
import {
  PRACTICE_SET_KINDS,
  readPracticeAssetFile,
  readPracticeTextFile,
  resolveInside,
  validatePracticeExtraction,
} from "./practice-extraction.ts";
import type { PracticeExtraction, PracticeSetKind } from "./practice-extraction.ts";

export const PRACTICE_CORPUS_SCHEMA_VERSION = 1 as const;
export const PRACTICE_CORPORA_DIRECTORY = "practice-corpora";
export const PRACTICE_CORPUS_FILE = "corpus.json";
export const PRACTICE_INLINE_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
export const PRACTICE_PROBLEM_STATES = ["unattempted", "attempted", "solved", "needs_review"] as const;
export type PracticeProblemState = (typeof PRACTICE_PROBLEM_STATES)[number];

export type PracticeTarget =
  | { readonly scope: "node"; readonly nodeId: string }
  | { readonly scope: "module"; readonly moduleId: string; readonly checkpointNodeId: string };

export interface PracticeStateAttribution {
  readonly type: "learner" | "tutor";
  readonly chatId?: string;
}

export interface PracticeProblemRecord {
  readonly id: string;
  readonly label: string;
  readonly promptPath: string;
  readonly solutionPath?: string;
  readonly assets: readonly string[];
  readonly state: PracticeProblemState;
  readonly stateUpdatedAt?: string;
  readonly stateUpdatedBy?: PracticeStateAttribution;
  readonly stateNote?: string;
}

export interface PracticeSetRecord {
  readonly id: string;
  readonly origin: {
    readonly scrapeJobId: string;
    readonly extractionSetId: string;
  };
  readonly title: string;
  readonly kind: PracticeSetKind;
  readonly sectionLabel?: string;
  readonly provenance: readonly string[];
  readonly sourceUrls?: readonly string[];
  readonly target: PracticeTarget;
  readonly problems: readonly PracticeProblemRecord[];
}

export interface PracticeCorpus {
  readonly schemaVersion: typeof PRACTICE_CORPUS_SCHEMA_VERSION;
  readonly pathId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sets: readonly PracticeSetRecord[];
}

export interface PracticeStateCounts extends Readonly<Record<PracticeProblemState, number>> {}

export interface PracticeSetSummary {
  readonly id: string;
  readonly title: string;
  readonly kind: PracticeSetKind;
  readonly sectionLabel?: string;
  readonly target: PracticeTarget;
  readonly problemCount: number;
  readonly counts: PracticeStateCounts;
  readonly provenance: readonly string[];
}

export interface PracticeAssetView {
  readonly path: string;
  readonly name: string;
  readonly byteSize: number;
  readonly reason: "large" | "unsupported";
}

export interface PracticeProblemView {
  readonly id: string;
  readonly label: string;
  readonly state: PracticeProblemState;
  readonly stateNote?: string;
  readonly promptMarkdown: string;
  readonly solutionMarkdown?: string;
  readonly hasSolution: boolean;
  readonly assets: readonly PracticeAssetView[];
}

export interface PracticeWorksheet {
  readonly set: PracticeSetSummary;
  readonly problems: readonly PracticeProblemView[];
}

export interface PracticeCorpusStore {
  get(pathId: string): PracticeCorpus | null;
  list(pathId: string): readonly PracticeSetSummary[];
  attachFromScrape(input: {
    readonly pathId: string;
    readonly scrapeJobId: string;
    readonly extractionRoot: string;
    readonly extraction?: PracticeExtraction;
    readonly mappings: readonly { readonly setId: string; readonly target: PracticeTarget }[];
    readonly now?: string;
  }): PracticeCorpus;
  updateSetTarget(input: {
    readonly pathId: string;
    readonly setId: string;
    readonly target: PracticeTarget;
    readonly now?: string;
  }): PracticeCorpus;
  updateProblemState(input: {
    readonly pathId: string;
    readonly setId: string;
    readonly problemId: string;
    readonly state: PracticeProblemState;
    readonly actor: PracticeStateAttribution;
    readonly note?: string;
    readonly now?: string;
  }): { readonly corpus: PracticeCorpus; readonly changed: boolean };
  worksheet(pathId: string, setId: string): PracticeWorksheet;
  readProblem(input: {
    readonly pathId: string;
    readonly setId: string;
    readonly problemId: string;
    readonly includeSolution?: boolean;
  }): PracticeProblemView;
  assetFile(input: {
    readonly pathId: string;
    readonly setId: string;
    readonly problemId: string;
    readonly assetPath: string;
  }): string;
  deleteForPath(pathId: string): boolean;
}

const PATH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CORPUS_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,139}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(message);
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) fail(`${field} must be a non-empty string.`);
  if (value.length > max) fail(`${field} must be at most ${max} characters.`);
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, field, max);
}

function stringArray(value: unknown, field: string, maxEntries: number, maxChars: number): readonly string[] {
  if (!Array.isArray(value)) fail(`${field} must be an array.`);
  if (value.length > maxEntries) fail(`${field} must have at most ${maxEntries} entries.`);
  return value.map((entry, index) => text(entry, `${field}[${index}]`, maxChars));
}

function optionalStringArray(value: unknown, field: string, maxEntries: number, maxChars: number): readonly string[] | undefined {
  return value === undefined ? undefined : stringArray(value, field, maxEntries, maxChars);
}

function assertPathId(pathId: string): string {
  if (!PATH_ID_PATTERN.test(pathId) || pathId.includes("..")) fail(`Invalid learning path id for practice corpus: ${pathId}`);
  return pathId;
}

function assertCorpusId(value: string, field: string): string {
  if (!CORPUS_ID_PATTERN.test(value)) fail(`${field} must use lowercase letters, digits, dots, underscores or hyphens.`);
  return value;
}

function parseTarget(value: unknown, field = "target"): PracticeTarget {
  const record = isRecord(value) ? value : {};
  if (record.scope === "node") {
    return { scope: "node", nodeId: text(record.nodeId, `${field}.nodeId`, 128) };
  }
  if (record.scope === "module") {
    return {
      scope: "module",
      moduleId: text(record.moduleId, `${field}.moduleId`, 128),
      checkpointNodeId: text(record.checkpointNodeId, `${field}.checkpointNodeId`, 128),
    };
  }
  fail(`${field}.scope must be node or module.`);
}

function parseAttribution(value: unknown, field: string): PracticeStateAttribution | undefined {
  if (value === undefined) return undefined;
  const record = isRecord(value) ? value : {};
  const type = record.type;
  if (type !== "learner" && type !== "tutor") fail(`${field}.type must be learner or tutor.`);
  return {
    type,
    ...(record.chatId === undefined ? {} : { chatId: text(record.chatId, `${field}.chatId`, 128) }),
  };
}

function parseProblemRecord(value: unknown, index: number): PracticeProblemRecord {
  const field = `sets[].problems[${index}]`;
  const record = isRecord(value) ? value : {};
  const state = record.state;
  if (typeof state !== "string" || !(PRACTICE_PROBLEM_STATES as readonly string[]).includes(state)) {
    fail(`${field}.state must be one of: ${PRACTICE_PROBLEM_STATES.join(", ")}.`);
  }
  return {
    id: text(record.id, `${field}.id`, 140),
    label: text(record.label, `${field}.label`, 120),
    promptPath: text(record.promptPath, `${field}.promptPath`, 500),
    ...(record.solutionPath === undefined ? {} : { solutionPath: optionalText(record.solutionPath, `${field}.solutionPath`, 500) }),
    assets: record.assets === undefined ? [] : stringArray(record.assets, `${field}.assets`, 100, 300),
    state: state as PracticeProblemState,
    ...(record.stateUpdatedAt === undefined ? {} : { stateUpdatedAt: optionalText(record.stateUpdatedAt, `${field}.stateUpdatedAt`, 100) }),
    ...(record.stateUpdatedBy === undefined ? {} : { stateUpdatedBy: parseAttribution(record.stateUpdatedBy, `${field}.stateUpdatedBy`) }),
    ...(record.stateNote === undefined ? {} : { stateNote: optionalText(record.stateNote, `${field}.stateNote`, 1_000) }),
  };
}

function parseSetRecord(value: unknown, index: number): PracticeSetRecord {
  const field = `sets[${index}]`;
  const record = isRecord(value) ? value : {};
  const kind = record.kind;
  if (typeof kind !== "string" || !(PRACTICE_SET_KINDS as readonly string[]).includes(kind)) {
    fail(`${field}.kind must be one of: ${PRACTICE_SET_KINDS.join(", ")}.`);
  }
  const origin = isRecord(record.origin) ? record.origin : {};
  if (!Array.isArray(record.problems)) fail(`${field}.problems must be an array.`);
  return {
    id: text(record.id, `${field}.id`, 140),
    origin: {
      scrapeJobId: text(origin.scrapeJobId, `${field}.origin.scrapeJobId`, 200),
      extractionSetId: text(origin.extractionSetId, `${field}.origin.extractionSetId`, 140),
    },
    title: text(record.title, `${field}.title`, 300),
    kind: kind as PracticeSetKind,
    ...(record.sectionLabel === undefined ? {} : { sectionLabel: optionalText(record.sectionLabel, `${field}.sectionLabel`, 200) }),
    provenance: stringArray(record.provenance, `${field}.provenance`, 500, 1_000),
    ...(record.sourceUrls === undefined ? {} : { sourceUrls: optionalStringArray(record.sourceUrls, `${field}.sourceUrls`, 1_000, 2_000) }),
    target: parseTarget(record.target, `${field}.target`),
    problems: record.problems.map(parseProblemRecord),
  };
}

function parseCorpus(value: unknown, filename: string): PracticeCorpus {
  try {
    const record = isRecord(value) ? value : {};
    if (record.schemaVersion !== PRACTICE_CORPUS_SCHEMA_VERSION) fail("unsupported schemaVersion.");
    if (!Array.isArray(record.sets)) fail("sets must be an array.");
    return {
      schemaVersion: PRACTICE_CORPUS_SCHEMA_VERSION,
      pathId: text(record.pathId, "pathId", 128),
      createdAt: text(record.createdAt, "createdAt", 100),
      updatedAt: text(record.updatedAt, "updatedAt", 100),
      sets: record.sets.map(parseSetRecord),
    };
  } catch (error) {
    throw new Error(`Practice corpus at ${filename} is corrupt: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function atomicWrite(filename: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, filename);
}

function emptyCounts(): Record<PracticeProblemState, number> {
  return { unattempted: 0, attempted: 0, solved: 0, needs_review: 0 };
}

export function practiceStateCounts(problems: readonly { readonly state: PracticeProblemState }[]): PracticeStateCounts {
  const counts = emptyCounts();
  for (const problem of problems) counts[problem.state] += 1;
  return counts;
}

export function summarizePracticeSet(set: PracticeSetRecord): PracticeSetSummary {
  return {
    id: set.id,
    title: set.title,
    kind: set.kind,
    ...(set.sectionLabel === undefined ? {} : { sectionLabel: set.sectionLabel }),
    target: set.target,
    problemCount: set.problems.length,
    counts: practiceStateCounts(set.problems),
    provenance: set.provenance,
  };
}

/** Parse one externally supplied practice target with the corpus contract. */
export function parsePracticeTarget(value: unknown): PracticeTarget {
  return parseTarget(value);
}

/** Validate a target against the current path structure. Returns null when valid. */
export function practiceTargetError(path: LearningPath, target: PracticeTarget): string | null {
  if (target.scope === "node") {
    return path.modules.some((module) => module.nodes.some((node) => node.id === target.nodeId))
      ? null
      : `Unknown practice target node: ${target.nodeId}`;
  }
  const module = path.modules.find((candidate) => candidate.id === target.moduleId);
  if (!module) return `Unknown practice target module: ${target.moduleId}`;
  const checkpoint = module.nodes.find((node) => node.id === target.checkpointNodeId);
  if (!checkpoint) return `Checkpoint node ${target.checkpointNodeId} is not inside module ${target.moduleId}.`;
  if (checkpoint.type !== "checkpoint") return `Practice checkpoint node ${target.checkpointNodeId} is type ${checkpoint.type}, not checkpoint.`;
  return null;
}

export function practiceSetTargetError(path: LearningPath, kind: PracticeSetKind, target: PracticeTarget): string | null {
  if (kind === "practice" && target.scope !== "node") {
    return `Practice set kind ${kind} must target one roadmap node, not a module checkpoint.`;
  }
  if (kind !== "practice" && target.scope !== "module") {
    return `Practice set kind ${kind} must target a module plus checkpoint node.`;
  }
  return practiceTargetError(path, target);
}

function targetKey(target: PracticeTarget): string {
  return target.scope === "node"
    ? `node:${target.nodeId}`
    : `module:${target.moduleId}:checkpoint:${target.checkpointNodeId}`;
}

function mimeForAsset(filename: string): string | null {
  const extension = path.extname(filename).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  if (extension === ".webp") return "image/webp";
  if (extension === ".svg") return "image/svg+xml";
  return null;
}

function corpusSetId(scrapeJobId: string, extractionSetId: string): string {
  const prefix = scrapeJobId.replace(/[^a-z0-9]/gi, "").toLowerCase() || "scrape";
  return assertCorpusId(`${prefix}-${extractionSetId}`, "practice corpus set id");
}


function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function copyTextAsset(sourceRoot: string, targetRoot: string, relative: string): void {
  const bytes = readPracticeAssetFile(sourceRoot, relative, `practice asset ${relative}`);
  const target = resolveInside(targetRoot, relative, `practice asset ${relative}`);
  atomicWrite(target, bytes);
}

export function createPracticeCorpusStore(dataDirectory: string): PracticeCorpusStore {
  const root = path.join(dataDirectory, PRACTICE_CORPORA_DIRECTORY);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) throw new Error(`Refusing to follow symlinked practice corpus directory: ${root}`);
  if (rootStat && !rootStat.isDirectory()) throw new Error(`Practice corpus path is not a directory: ${root}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });

  const directoryFor = (pathId: string): string => {
    assertPathId(pathId);
    const directory = path.resolve(root, pathId);
    const difference = path.relative(path.resolve(root), directory);
    if (difference === "" || difference.startsWith("..") || path.isAbsolute(difference)) {
      throw new Error(`Invalid practice corpus directory for path ${pathId}.`);
    }
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`Refusing to follow symlinked practice corpus directory: ${directory}`);
    return directory;
  };

  const corpusFilename = (pathId: string): string => path.join(directoryFor(pathId), PRACTICE_CORPUS_FILE);

  const load = (pathId: string): PracticeCorpus | null => {
    const filename = corpusFilename(pathId);
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Practice corpus at ${filename} is not a regular file.`);
    const corpus = parseCorpus(JSON.parse(fs.readFileSync(filename, "utf8")), filename);
    if (corpus.pathId !== pathId) {
      throw new Error(`Practice corpus at ${filename} is corrupt: pathId "${corpus.pathId}" does not match directory "${pathId}".`);
    }
    return corpus;
  };

  const save = (corpus: PracticeCorpus): PracticeCorpus => {
    atomicWrite(corpusFilename(corpus.pathId), `${JSON.stringify(corpus, null, 2)}\n`);
    return corpus;
  };

  const requireCorpus = (pathId: string): PracticeCorpus => {
    const corpus = load(pathId);
    if (!corpus) throw new Error(`Learning path ${pathId} has no structured practice corpus.`);
    return corpus;
  };

  const requireSet = (corpus: PracticeCorpus, setId: string): PracticeSetRecord => {
    const set = corpus.sets.find((candidate) => candidate.id === setId);
    if (!set) throw new Error(`Unknown practice set: ${setId}`);
    return set;
  };

  const requireProblem = (set: PracticeSetRecord, problemId: string): PracticeProblemRecord => {
    const problem = set.problems.find((candidate) => candidate.id === problemId);
    if (!problem) throw new Error(`Unknown practice problem: ${problemId}`);
    return problem;
  };

  const renderMarkdown = (corpusRoot: string, markdown: string, assets: readonly string[]): {
    readonly markdown: string;
    readonly assets: readonly PracticeAssetView[];
  } => {
    let rendered = markdown;
    const fallbacks: PracticeAssetView[] = [];
    for (const asset of [...new Set(assets)]) {
      const filename = resolveInside(corpusRoot, asset, `practice asset ${asset}`);
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        fallbacks.push({ path: asset, name: path.posix.basename(asset), byteSize: 0, reason: "unsupported" });
        continue;
      }
      const mime = mimeForAsset(asset);
      if (mime === null || stat.size > PRACTICE_INLINE_IMAGE_MAX_BYTES) {
        fallbacks.push({
          path: asset,
          name: path.posix.basename(asset),
          byteSize: stat.size,
          reason: mime === null ? "unsupported" : "large",
        });
        continue;
      }
      const data = `data:${mime};base64,${fs.readFileSync(filename).toString("base64")}`;
      const reference = new RegExp(`(\\]\\(|\\ssrc\\s*=\\s*["'])(?:\\.\\./\\.\\./|\\.\\./|\\./)?${escapeRegExp(asset)}(?=[\\s)"'<>\`]|$)`, "gi");
      rendered = rendered.replace(reference, (_whole, prefix: string) => `${prefix}${data}`);
    }
    return { markdown: rendered, assets: fallbacks };
  };

  const problemView = (
    corpus: PracticeCorpus,
    set: PracticeSetRecord,
    problem: PracticeProblemRecord,
    includeSolution: boolean,
  ): PracticeProblemView => {
    const corpusRoot = directoryFor(corpus.pathId);
    const prompt = readPracticeTextFile(corpusRoot, problem.promptPath, `practice prompt ${problem.promptPath}`);
    const renderedPrompt = renderMarkdown(corpusRoot, prompt, problem.assets);
    let solutionMarkdown: string | undefined;
    const fallbackAssets = [...renderedPrompt.assets];
    if (includeSolution && problem.solutionPath !== undefined) {
      const solution = readPracticeTextFile(corpusRoot, problem.solutionPath, `practice solution ${problem.solutionPath}`);
      const renderedSolution = renderMarkdown(corpusRoot, solution, problem.assets);
      solutionMarkdown = renderedSolution.markdown;
      const seen = new Set(fallbackAssets.map((asset) => asset.path));
      for (const asset of renderedSolution.assets) {
        if (!seen.has(asset.path)) fallbackAssets.push(asset);
      }
    }
    return {
      id: problem.id,
      label: problem.label,
      state: problem.state,
      ...(problem.stateNote === undefined ? {} : { stateNote: problem.stateNote }),
      promptMarkdown: renderedPrompt.markdown,
      ...(solutionMarkdown === undefined ? {} : { solutionMarkdown }),
      hasSolution: problem.solutionPath !== undefined,
      assets: fallbackAssets,
    };
  };

  return {
    get: load,

    list(pathId) {
      return (load(pathId)?.sets ?? []).map(summarizePracticeSet);
    },

    attachFromScrape(input) {
      assertPathId(input.pathId);
      const extraction = input.extraction ?? validatePracticeExtraction(input.extractionRoot);
      if (extraction.sets.length > 0 && input.mappings.length === 0) {
        throw new Error("Practice extraction mappings must cover every extracted set.");
      }
      const mappings = new Map(input.mappings.map((mapping) => [mapping.setId, mapping.target] as const));
      for (const set of extraction.sets) {
        if (!mappings.has(set.id)) throw new Error(`Missing practice mapping for extracted set "${set.id}".`);
      }
      for (const key of mappings.keys()) {
        if (!extraction.sets.some((set) => set.id === key)) throw new Error(`Practice mapping references unknown extracted set "${key}".`);
      }
      const now = input.now ?? new Date().toISOString();
      const existing = load(input.pathId);
      const corpusRoot = directoryFor(input.pathId);
      fs.mkdirSync(corpusRoot, { recursive: true, mode: 0o700 });
      const nextSets = [...(existing?.sets ?? [])];

      for (const extractedSet of extraction.sets) {
        const target = mappings.get(extractedSet.id)!;
        const id = corpusSetId(input.scrapeJobId, extractedSet.id);
        const priorIndex = nextSets.findIndex((set) => set.id === id);
        const prior = priorIndex === -1 ? null : nextSets[priorIndex]!;
        const problems = extractedSet.problems.map((extractedProblem) => {
          const promptTarget = `problems/${id}/${extractedProblem.id}.md`;
          const solutionTarget = extractedProblem.solution === undefined
            ? undefined
            : `solutions/${id}/${extractedProblem.id}.solution.md`;
          atomicWrite(
            resolveInside(corpusRoot, promptTarget, `practice prompt ${promptTarget}`),
            readPracticeTextFile(input.extractionRoot, extractedProblem.prompt, `practice prompt ${extractedProblem.prompt}`),
          );
          if (extractedProblem.solution !== undefined && solutionTarget !== undefined) {
            atomicWrite(
              resolveInside(corpusRoot, solutionTarget, `practice solution ${solutionTarget}`),
              readPracticeTextFile(input.extractionRoot, extractedProblem.solution, `practice solution ${extractedProblem.solution}`),
            );
          }
          for (const asset of extractedProblem.assets) copyTextAsset(input.extractionRoot, corpusRoot, asset);
          const previousProblem = prior?.problems.find((problem) => problem.id === extractedProblem.id);
          return {
            id: extractedProblem.id,
            label: extractedProblem.label,
            promptPath: promptTarget,
            ...(solutionTarget === undefined ? {} : { solutionPath: solutionTarget }),
            assets: extractedProblem.assets,
            state: previousProblem?.state ?? "unattempted",
            ...(previousProblem?.stateUpdatedAt === undefined ? {} : { stateUpdatedAt: previousProblem.stateUpdatedAt }),
            ...(previousProblem?.stateUpdatedBy === undefined ? {} : { stateUpdatedBy: previousProblem.stateUpdatedBy }),
            ...(previousProblem?.stateNote === undefined ? {} : { stateNote: previousProblem.stateNote }),
          } satisfies PracticeProblemRecord;
        });
        const nextSet: PracticeSetRecord = {
          id,
          origin: { scrapeJobId: input.scrapeJobId, extractionSetId: extractedSet.id },
          title: extractedSet.title,
          kind: extractedSet.kind,
          ...(extractedSet.sectionLabel === undefined ? {} : { sectionLabel: extractedSet.sectionLabel }),
          provenance: extractedSet.provenance,
          ...(extractedSet.sourceUrls === undefined ? {} : { sourceUrls: extractedSet.sourceUrls }),
          target,
          problems,
        };
        if (priorIndex === -1) nextSets.push(nextSet);
        else nextSets[priorIndex] = nextSet;
      }

      const corpus: PracticeCorpus = {
        schemaVersion: PRACTICE_CORPUS_SCHEMA_VERSION,
        pathId: input.pathId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        sets: nextSets,
      };
      return save(corpus);
    },

    updateSetTarget(input) {
      const corpus = requireCorpus(input.pathId);
      const set = requireSet(corpus, input.setId);
      if (targetKey(set.target) === targetKey(input.target)) return corpus;
      return save({
        ...corpus,
        updatedAt: input.now ?? new Date().toISOString(),
        sets: corpus.sets.map((candidate) => candidate.id === input.setId ? { ...candidate, target: input.target } : candidate),
      });
    },

    updateProblemState(input) {
      if (input.actor.type === "tutor" && input.state === "unattempted") {
        throw new Error("Tutor sessions cannot reset a problem to unattempted.");
      }
      const corpus = requireCorpus(input.pathId);
      const set = requireSet(corpus, input.setId);
      const problem = requireProblem(set, input.problemId);
      const note = input.note?.trim() ? input.note.trim().slice(0, 1_000) : undefined;
      const sameActor = problem.stateUpdatedBy?.type === input.actor.type &&
        problem.stateUpdatedBy?.chatId === input.actor.chatId;
      if (problem.state === input.state && problem.stateNote === note && sameActor) {
        return { corpus, changed: false };
      }
      const now = input.now ?? new Date().toISOString();
      const next = {
        ...corpus,
        updatedAt: now,
        sets: corpus.sets.map((candidateSet) => candidateSet.id !== set.id ? candidateSet : {
          ...candidateSet,
          problems: candidateSet.problems.map((candidate) => candidate.id !== problem.id ? candidate : {
            ...candidate,
            state: input.state,
            stateUpdatedAt: now,
            stateUpdatedBy: input.actor,
            ...(note === undefined ? {} : { stateNote: note }),
          }),
        }),
      };
      return { corpus: save(next), changed: true };
    },

    worksheet(pathId, setId) {
      const corpus = requireCorpus(pathId);
      const set = requireSet(corpus, setId);
      return {
        set: summarizePracticeSet(set),
        problems: set.problems.map((problem) => problemView(corpus, set, problem, false)),
      };
    },

    readProblem(input) {
      const corpus = requireCorpus(input.pathId);
      const set = requireSet(corpus, input.setId);
      const problem = requireProblem(set, input.problemId);
      return problemView(corpus, set, problem, input.includeSolution === true);
    },

    assetFile(input) {
      const corpus = requireCorpus(input.pathId);
      const set = requireSet(corpus, input.setId);
      const problem = requireProblem(set, input.problemId);
      if (!problem.assets.includes(input.assetPath)) {
        throw new Error(`Asset ${input.assetPath} is not registered for practice problem ${input.problemId}.`);
      }
      return resolveInside(directoryFor(input.pathId), input.assetPath, "practice asset");
    },

    deleteForPath(pathId) {
      const directory = directoryFor(pathId);
      if (!fs.existsSync(directory)) return false;
      const realRoot = fs.realpathSync(root);
      const realDirectory = fs.realpathSync(directory);
      const difference = path.relative(realRoot, realDirectory);
      if (difference === "" || difference.startsWith("..") || path.isAbsolute(difference)) {
        throw new Error(`Refusing to delete unsafe practice corpus directory: ${directory}`);
      }
      fs.rmSync(realDirectory, { recursive: true, force: true });
      return true;
    },
  };
}
