/** Structured practice extraction produced inside a course-scrape workspace.
 *
 * The human-readable Markdown artifacts remain the source-library corpus. This
 * machine-readable index is the extraction contract for real practice rows:
 * OpenCode writes one small Markdown file per problem/solution and this module
 * validates the shape before any of it becomes learner-facing course state.
 */
import fs from "node:fs";
import path from "node:path";

export const PRACTICE_EXTRACTION_SCHEMA_VERSION = 1 as const;
export const PRACTICE_INDEX_FILE = "practice-index.json";
export const PRACTICE_DIRECTORY = "practice";
export const PRACTICE_ASSETS_DIRECTORY = "assets";
export const PRACTICE_SET_KINDS = ["practice", "assignment", "exam"] as const;
export type PracticeSetKind = (typeof PRACTICE_SET_KINDS)[number];

export interface PracticeProblemExtraction {
  readonly id: string;
  readonly label: string;
  /** Forward-slashed workspace-relative Markdown path. */
  readonly prompt: string;
  /** Forward-slashed workspace-relative Markdown path when the source has one. */
  readonly solution?: string;
  /** Forward-slashed workspace-relative asset paths used by this problem. */
  readonly assets: readonly string[];
}

export interface PracticeSetExtraction {
  readonly id: string;
  readonly title: string;
  readonly kind: PracticeSetKind;
  readonly sectionLabel?: string;
  readonly provenance: readonly string[];
  readonly sourceUrls?: readonly string[];
  readonly problems: readonly PracticeProblemExtraction[];
}

export interface PracticeExtraction {
  readonly schemaVersion: typeof PRACTICE_EXTRACTION_SCHEMA_VERSION;
  readonly sets: readonly PracticeSetExtraction[];
  readonly problemCount: number;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const ASSET_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,299}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string.`);
  }
  if (value.length > max) throw new Error(`${field} must be at most ${max} characters.`);
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, field, max);
}

function stringArray(value: unknown, field: string, maxEntries: number, maxChars: number): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array.`);
  if (value.length > maxEntries) throw new Error(`${field} must have at most ${maxEntries} entries.`);
  return value.map((entry, index) => text(entry, `${field}[${index}]`, maxChars));
}

function optionalStringArray(
  value: unknown,
  field: string,
  maxEntries: number,
  maxChars: number,
): readonly string[] | undefined {
  return value === undefined ? undefined : stringArray(value, field, maxEntries, maxChars);
}

function id(value: unknown, field: string): string {
  const parsed = text(value, field, 100);
  if (!ID_PATTERN.test(parsed)) {
    throw new Error(`${field} must use lowercase letters, digits, dots, underscores or hyphens.`);
  }
  return parsed;
}

function forwardSlashesOnly(value: string, field: string): void {
  if (path.isAbsolute(value) || value.includes("\\")) {
    throw new Error(`${field} must be a relative forward-slashed path.`);
  }
  if (value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`${field} must not contain empty or parent-directory segments.`);
  }
}

export function resolveInside(root: string, relative: string, field: string): string {
  forwardSlashesOnly(relative, field);
  const resolved = path.resolve(root, relative);
  const difference = path.relative(path.resolve(root), resolved);
  if (difference === "" || difference.startsWith("..") || path.isAbsolute(difference)) {
    throw new Error(`${field} escapes its allowed directory.`);
  }
  return resolved;
}

function assertNoSymlinkComponents(root: string, candidate: string, field: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${field} escapes its allowed directory.`);
  }
  let current = path.resolve(root);
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`${field} must not contain symlinked path components.`);
  }
}

function existingFile(root: string, relative: string, field: string): string {
  const resolved = resolveInside(root, relative, field);
  assertNoSymlinkComponents(root, resolved, field);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) throw new Error(`${field} is missing: ${relative}.`);
  if (!stat.isFile()) throw new Error(`${field} is not a regular file: ${relative}.`);
  if (stat.size === 0) throw new Error(`${field} is empty: ${relative}.`);
  return resolved;
}

/** Read one validated UTF-8 problem/solution file. */
export function readPracticeTextFile(root: string, relative: string, field = "practice file"): string {
  const filename = existingFile(root, relative, field);
  const content = fs.readFileSync(filename, "utf8");
  if (content.trim().length === 0) throw new Error(`${field} is empty: ${relative}.`);
  return content;
}

/** Read one validated asset as bytes; callers decide any presentation budget. */
export function readPracticeAssetFile(root: string, relative: string, field = "practice asset"): Buffer {
  return fs.readFileSync(existingFile(root, relative, field));
}

function assetPath(value: unknown, field: string): string {
  const parsed = text(value, field, 300);
  forwardSlashesOnly(parsed, field);
  if (!parsed.startsWith(`${PRACTICE_ASSETS_DIRECTORY}/`)) {
    throw new Error(`${field} must live under ${PRACTICE_ASSETS_DIRECTORY}/.`);
  }
  if (!ASSET_PATH_PATTERN.test(parsed) || parsed.includes(" ")) {
    throw new Error(`${field} must use plain ASCII path characters without spaces.`);
  }
  return parsed;
}

function parseProblem(value: unknown, setId: string, index: number): PracticeProblemExtraction {
  const field = `sets[].problems[${index}]`;
  const record = isRecord(value) ? value : {};
  const problemId = id(record.id, `${field}.id`);
  const expectedPrompt = `${PRACTICE_DIRECTORY}/${setId}/${problemId}.md`;
  const prompt = text(record.prompt, `${field}.prompt`, 500);
  forwardSlashesOnly(prompt, `${field}.prompt`);
  if (prompt !== expectedPrompt) {
    throw new Error(`${field}.prompt must be exactly ${expectedPrompt}.`);
  }
  const solution = optionalText(record.solution, `${field}.solution`, 500);
  if (solution !== undefined) {
    forwardSlashesOnly(solution, `${field}.solution`);
    const expectedSolution = `${PRACTICE_DIRECTORY}/${setId}/${problemId}.solution.md`;
    if (solution !== expectedSolution) {
      throw new Error(`${field}.solution must be exactly ${expectedSolution}.`);
    }
  }
  const assets = record.assets === undefined ? [] : stringArray(record.assets, `${field}.assets`, 100, 300);
  return {
    id: problemId,
    label: text(record.label, `${field}.label`, 120),
    prompt,
    ...(solution === undefined ? {} : { solution }),
    assets: assets.map((entry, assetIndex) => assetPath(entry, `${field}.assets[${assetIndex}]`)),
  };
}

function parseSet(value: unknown, index: number): PracticeSetExtraction {
  const field = `sets[${index}]`;
  const record = isRecord(value) ? value : {};
  const kind = record.kind;
  if (typeof kind !== "string" || !(PRACTICE_SET_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`${field}.kind must be one of: ${PRACTICE_SET_KINDS.join(", ")}.`);
  }
  const provenance = stringArray(record.provenance, `${field}.provenance`, 500, 1_000);
  if (provenance.length === 0) throw new Error(`${field}.provenance must not be empty.`);
  const setId = id(record.id, `${field}.id`);
  const problemsValue = record.problems;
  if (!Array.isArray(problemsValue)) throw new Error(`${field}.problems must be an array.`);
  const problems = problemsValue.map((entry, problemIndex) => parseProblem(entry, setId, problemIndex));
  const seenProblems = new Set<string>();
  for (const problem of problems) {
    if (seenProblems.has(problem.id)) throw new Error(`${field}.problems duplicates problem id "${problem.id}".`);
    seenProblems.add(problem.id);
  }
  return {
    id: setId,
    title: text(record.title, `${field}.title`, 300),
    kind: kind as PracticeSetKind,
    ...(record.sectionLabel === undefined ? {} : { sectionLabel: optionalText(record.sectionLabel, `${field}.sectionLabel`, 200) }),
    provenance,
    ...(record.sourceUrls === undefined ? {} : { sourceUrls: optionalStringArray(record.sourceUrls, `${field}.sourceUrls`, 1_000, 2_000) }),
    problems,
  };
}

/** Validate `practice-index.json` and every file it references under one workspace.
 * The returned extraction contains metadata/paths only; file bytes are read lazily
 * through `readPracticeTextFile`/`readPracticeAssetFile` by the importing module. */
export function validatePracticeExtraction(workDirectory: string): PracticeExtraction {
  const rootStat = fs.lstatSync(workDirectory, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("practice extraction workspace is missing or unsafe.");
  }
  const indexFilename = resolveInside(workDirectory, PRACTICE_INDEX_FILE, PRACTICE_INDEX_FILE);
  assertNoSymlinkComponents(workDirectory, indexFilename, PRACTICE_INDEX_FILE);
  if (!fs.existsSync(indexFilename)) {
    throw new Error(`${PRACTICE_INDEX_FILE} is missing.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(indexFilename, "utf8"));
  } catch {
    throw new Error(`${PRACTICE_INDEX_FILE} is not valid JSON.`);
  }
  const record = isRecord(raw) ? raw : {};
  if (record.schemaVersion !== PRACTICE_EXTRACTION_SCHEMA_VERSION) {
    throw new Error(`${PRACTICE_INDEX_FILE}.schemaVersion must be ${PRACTICE_EXTRACTION_SCHEMA_VERSION}.`);
  }
  if (!Array.isArray(record.sets)) throw new Error(`${PRACTICE_INDEX_FILE}.sets must be an array.`);
  const sets = record.sets.map(parseSet);
  const seenSets = new Set<string>();
  let problemCount = 0;
  for (const set of sets) {
    if (seenSets.has(set.id)) throw new Error(`duplicate practice set id "${set.id}".`);
    seenSets.add(set.id);
    for (const problem of set.problems) {
      problemCount += 1;
      readPracticeTextFile(workDirectory, problem.prompt, `practice prompt ${problem.prompt}`);
      if (problem.solution !== undefined) {
        readPracticeTextFile(workDirectory, problem.solution, `practice solution ${problem.solution}`);
      }
      for (const asset of problem.assets) {
        readPracticeAssetFile(workDirectory, asset, `practice asset ${asset}`);
      }
    }
  }
  return {
    schemaVersion: PRACTICE_EXTRACTION_SCHEMA_VERSION,
    sets,
    problemCount,
  };
}
