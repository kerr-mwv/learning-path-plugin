/** Durable, resumable course ingestion supervised by the plugin and crawled by OpenCode.
 *
 * OpenCode owns the crawl frontier, extraction decisions and `state.json`. This
 * module owns the durable job record, restart/cancel lifecycle, completion
 * manifest validation, source-library import, asset-link rewriting and Architect
 * notification. The split is deliberate: the agent can be flexible, but only
 * validated Markdown artifacts enter the learner's source corpus.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginSettings } from "./domain.ts";
import {
  MAX_OPENCODE_TIMEOUT_MS,
  runOpenCodeAcpTask,
} from "./opencode-acp.ts";
import type { OpenCodeRunOptions, OpenCodeRunResult } from "./opencode-acp.ts";
import { MAX_SOURCE_BYTES } from "./store.ts";
import type { LearningPathStore } from "./store.ts";
import { validatePracticeExtraction } from "./practice-extraction.ts";
import type { PracticeExtraction } from "./practice-extraction.ts";

export const COURSE_SCRAPE_SCHEMA_VERSION = 1 as const;
export const COURSE_SCRAPES_DIRECTORY = "course-scrapes";
export const COURSE_SCRAPE_JOB_FILE = "job.json";
export const COURSE_SCRAPE_WORK_DIRECTORY = "work";
export const COURSE_SCRAPE_MANIFEST_FILE = "manifest.json";
export const MAX_COURSE_SCRAPE_RESPONSE_EXCERPT_CHARS = 1_000;
const MAX_CONSECUTIVE_INFRASTRUCTURE_ERRORS = 3;

export const COURSE_SCRAPE_ARTIFACT_KINDS = [
  "notes",
  "practice_problems",
  "practice_solutions",
  "assignment_problems",
  "assignment_solutions",
  "exam_problems",
  "exam_solutions",
  "reference",
  "other",
] as const;
export type CourseScrapeArtifactKind = (typeof COURSE_SCRAPE_ARTIFACT_KINDS)[number];

export type CourseScrapeJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface CourseScrapeInput {
  readonly type: "url" | "source";
  /** Deduplication key: normalized URL or `source:<sourceId>`. */
  readonly key: string;
  /** Learner-visible label: the URL or uploaded source name. */
  readonly label: string;
  readonly url?: string;
  readonly sourceId?: string;
  readonly sourceName?: string;
}

export interface CourseScrapeStats {
  readonly pagesFetched?: number;
  readonly filesFetched?: number;
  readonly externalFetched?: number;
  readonly bytesDownloaded?: number;
  readonly assetsDownloaded?: number;
}

export interface CourseScrapeImportedSource {
  readonly sourceId: string;
  readonly name: string;
  readonly kind: CourseScrapeArtifactKind;
  readonly byteSize?: number;
  readonly deduplicated: boolean;
}

export interface CourseScrapeNotificationState {
  readonly kind: "completed" | "failed";
  readonly pendingChatIds: readonly string[];
}

export interface CourseScrapeJob {
  readonly schemaVersion: typeof COURSE_SCRAPE_SCHEMA_VERSION;
  readonly id: string;
  readonly input: CourseScrapeInput;
  readonly architectChatIds: readonly string[];
  readonly focus?: string;
  readonly status: CourseScrapeJobStatus;
  readonly iterations: number;
  readonly consecutiveErrors: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly opencodeSessionId?: string;
  readonly courseTitle?: string;
  readonly stats?: CourseScrapeStats;
  readonly warnings?: readonly string[];
  readonly importedSources?: readonly CourseScrapeImportedSource[];
  readonly practiceSetCount?: number;
  readonly practiceProblemCount?: number;
  readonly notification?: CourseScrapeNotificationState;
  readonly lastError?: string;
  readonly error?: string;
  readonly lastResponseExcerpt?: string;
  readonly lastToolsUsed?: readonly string[];
}

export interface CourseScrapeJobSummary {
  readonly id: string;
  readonly input: CourseScrapeInput;
  readonly architectChatIds: readonly string[];
  readonly status: CourseScrapeJobStatus;
  readonly iterations: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly courseTitle?: string;
  readonly stats?: CourseScrapeStats;
  readonly warnings?: readonly string[];
  readonly importedSources?: readonly CourseScrapeImportedSource[];
  readonly practiceSetCount?: number;
  readonly practiceProblemCount?: number;
  readonly error?: string;
  readonly lastError?: string;
}

export interface StartCourseScrapeOptions {
  readonly architectChatId: string;
  readonly url?: string;
  readonly sourceId?: string;
  readonly focus?: string;
}

export interface CourseScrapePracticeExtraction {
  readonly root: string;
  readonly extraction: PracticeExtraction;
}

export interface CourseScrapeManager {
  start(options: StartCourseScrapeOptions): { readonly job: CourseScrapeJobSummary; readonly deduplicated: boolean };
  list(architectChatId?: string): readonly CourseScrapeJobSummary[];
  get(id: string): CourseScrapeJobSummary | null;
  /** Validated structured practice extraction for a succeeded job. */
  practiceExtraction(id: string): CourseScrapePracticeExtraction;
  cancel(id: string): CourseScrapeJobSummary;
  waitForTerminal(id: string, timeoutMs?: number): Promise<CourseScrapeJobSummary>;
  /** Stop local processes/timers without marking jobs cancelled; nonterminal
   * records therefore resume on the next activation. */
  dispose(): void;
}

export interface CourseScrapeManagerDeps {
  readonly dataDirectory: string;
  readonly store: LearningPathStore;
  readonly settings: () => PluginSettings;
  readonly signal: AbortSignal;
  readonly sendToArchitect: (chatId: string, text: string, requestId: string) => Promise<void>;
  readonly onJobChanged?: (job: CourseScrapeJobSummary) => void;
  readonly runOpenCodeTask?: (options: OpenCodeRunOptions) => Promise<OpenCodeRunResult>;
  readonly now?: () => Date;
  /** Test seam for notification backoff; production uses five seconds. */
  readonly notificationRetryMs?: number;
  /** Test seam for manifest progress polling; production uses two seconds. */
  readonly progressPollMs?: number;
  /** Test seam for infrastructure/protocol backoff; production uses two seconds initially. */
  readonly errorRetryBaseMs?: number;
}

interface ManifestArtifact {
  readonly path: string;
  readonly name: string;
  readonly kind: CourseScrapeArtifactKind;
  readonly description: string;
  readonly provenance: readonly string[];
  readonly sourceUrls?: readonly string[];
}

interface ValidatedArtifact extends ManifestArtifact {
  readonly absolutePath: string;
  readonly markdown: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${field} must be a non-empty string.`);
  if (value.length > max) throw new Error(`${field} must be at most ${max} characters.`);
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return text(value, field, max);
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative finite number.`);
  }
  return value;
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
  if (value === undefined) return undefined;
  return stringArray(value, field, maxEntries, maxChars);
}

function atomicWrite(filename: string, content: string): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filename);
}

function isActive(job: CourseScrapeJob): boolean {
  return job.status === "queued" || job.status === "running";
}

function terminal(job: CourseScrapeJob): boolean {
  return !isActive(job);
}

function publicJob(job: CourseScrapeJob): CourseScrapeJobSummary {
  return {
    id: job.id,
    input: job.input,
    architectChatIds: job.architectChatIds,
    status: job.status,
    iterations: job.iterations,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    ...(job.completedAt === undefined ? {} : { completedAt: job.completedAt }),
    ...(job.courseTitle === undefined ? {} : { courseTitle: job.courseTitle }),
    ...(job.stats === undefined ? {} : { stats: job.stats }),
    ...(job.warnings === undefined ? {} : { warnings: job.warnings }),
    ...(job.importedSources === undefined ? {} : { importedSources: job.importedSources }),
    ...(job.practiceSetCount === undefined ? {} : { practiceSetCount: job.practiceSetCount }),
    ...(job.practiceProblemCount === undefined ? {} : { practiceProblemCount: job.practiceProblemCount }),
    ...(job.error === undefined ? {} : { error: job.error }),
    ...(job.lastError === undefined ? {} : { lastError: job.lastError }),
  };
}

function parseInput(value: unknown): CourseScrapeInput {
  const record = isRecord(value) ? value : {};
  const type = record.type;
  if (type !== "url" && type !== "source") throw new Error("job input type must be url or source.");
  return {
    type,
    key: text(record.key, "job input key", 2_500),
    label: text(record.label, "job input label", 2_500),
    ...(type === "url"
      ? { url: text(record.url, "job input url", 2_000) }
      : {
          sourceId: text(record.sourceId, "job input sourceId", 200),
          sourceName: optionalText(record.sourceName, "job input sourceName", 300),
        }),
  };
}

function parseNotification(value: unknown): CourseScrapeNotificationState | undefined {
  if (value === undefined) return undefined;
  const record = isRecord(value) ? value : {};
  const kind = record.kind;
  if (kind !== "completed" && kind !== "failed") throw new Error("job notification kind is invalid.");
  return {
    kind,
    pendingChatIds: stringArray(record.pendingChatIds, "job notification pendingChatIds", 20, 200),
  };
}

function parseImportedSources(value: unknown): readonly CourseScrapeImportedSource[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("job importedSources must be an array.");
  return value.map((entry, index) => {
    const record = isRecord(entry) ? entry : {};
    const kind = record.kind;
    if (typeof kind !== "string" || !(COURSE_SCRAPE_ARTIFACT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`job importedSources[${index}].kind is invalid.`);
    }
    return {
      sourceId: text(record.sourceId, `job importedSources[${index}].sourceId`, 200),
      name: text(record.name, `job importedSources[${index}].name`, 300),
      kind: kind as CourseScrapeArtifactKind,
      ...(record.byteSize === undefined ? {} : { byteSize: optionalNumber(record.byteSize, `job importedSources[${index}].byteSize`)! }),
      deduplicated: record.deduplicated === true,
    };
  });
}

function parseStats(value: unknown): CourseScrapeStats | undefined {
  if (value === undefined) return undefined;
  const record = isRecord(value) ? value : {};
  return {
    ...(record.pagesFetched === undefined ? {} : { pagesFetched: optionalNumber(record.pagesFetched, "stats.pagesFetched")! }),
    ...(record.filesFetched === undefined ? {} : { filesFetched: optionalNumber(record.filesFetched, "stats.filesFetched")! }),
    ...(record.externalFetched === undefined ? {} : { externalFetched: optionalNumber(record.externalFetched, "stats.externalFetched")! }),
    ...(record.bytesDownloaded === undefined ? {} : { bytesDownloaded: optionalNumber(record.bytesDownloaded, "stats.bytesDownloaded")! }),
    ...(record.assetsDownloaded === undefined ? {} : { assetsDownloaded: optionalNumber(record.assetsDownloaded, "stats.assetsDownloaded")! }),
  };
}

function parseJob(value: unknown, filename: string): CourseScrapeJob {
  try {
    const record = isRecord(value) ? value : {};
    if (record.schemaVersion !== COURSE_SCRAPE_SCHEMA_VERSION) throw new Error("unsupported schemaVersion.");
    const status = record.status;
    if (typeof status !== "string" || !["queued", "running", "succeeded", "failed", "cancelled"].includes(status)) {
      throw new Error("status is invalid.");
    }
    const iterations = optionalNumber(record.iterations, "iterations");
    const consecutiveErrors = optionalNumber(record.consecutiveErrors, "consecutiveErrors") ?? 0;
    if (iterations === undefined || !Number.isSafeInteger(iterations) || !Number.isSafeInteger(consecutiveErrors)) {
      throw new Error("iterations and consecutiveErrors must be safe integers.");
    }
    return {
      schemaVersion: COURSE_SCRAPE_SCHEMA_VERSION,
      id: text(record.id, "id", 200),
      input: parseInput(record.input),
      architectChatIds: stringArray(record.architectChatIds, "architectChatIds", 20, 200),
      ...(record.focus === undefined ? {} : { focus: optionalText(record.focus, "focus", 4_000) }),
      status: status as CourseScrapeJobStatus,
      iterations,
      consecutiveErrors,
      createdAt: text(record.createdAt, "createdAt", 100),
      updatedAt: text(record.updatedAt, "updatedAt", 100),
      ...(record.startedAt === undefined ? {} : { startedAt: optionalText(record.startedAt, "startedAt", 100) }),
      ...(record.completedAt === undefined ? {} : { completedAt: optionalText(record.completedAt, "completedAt", 100) }),
      ...(record.opencodeSessionId === undefined ? {} : { opencodeSessionId: optionalText(record.opencodeSessionId, "opencodeSessionId", 200) }),
      ...(record.courseTitle === undefined ? {} : { courseTitle: optionalText(record.courseTitle, "courseTitle", 300) }),
      ...(record.stats === undefined ? {} : { stats: parseStats(record.stats) }),
      ...(record.warnings === undefined ? {} : { warnings: optionalStringArray(record.warnings, "warnings", 100, 1_000) }),
      ...(record.importedSources === undefined ? {} : { importedSources: parseImportedSources(record.importedSources) }),
      ...(record.practiceSetCount === undefined ? {} : { practiceSetCount: optionalNumber(record.practiceSetCount, "practiceSetCount")! }),
      ...(record.practiceProblemCount === undefined ? {} : { practiceProblemCount: optionalNumber(record.practiceProblemCount, "practiceProblemCount")! }),
      ...(record.notification === undefined ? {} : { notification: parseNotification(record.notification) }),
      ...(record.lastError === undefined ? {} : { lastError: optionalText(record.lastError, "lastError", 2_000) }),
      ...(record.error === undefined ? {} : { error: optionalText(record.error, "error", 2_000) }),
      ...(record.lastResponseExcerpt === undefined ? {} : { lastResponseExcerpt: optionalText(record.lastResponseExcerpt, "lastResponseExcerpt", MAX_COURSE_SCRAPE_RESPONSE_EXCERPT_CHARS) }),
      ...(record.lastToolsUsed === undefined ? {} : { lastToolsUsed: optionalStringArray(record.lastToolsUsed, "lastToolsUsed", 40, 200) }),
    };
  } catch (error) {
    throw new Error(`Course scrape job at ${filename} is corrupt: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function resolveInside(root: string, relative: string, field: string): string {
  if (path.isAbsolute(relative)) throw new Error(`${field} must be relative.`);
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
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new Error(`${field} is missing.`);
    if (stat.isSymbolicLink()) throw new Error(`${field} must not contain symlink components.`);
  }
}

function realInside(root: string, candidate: string, field: string): string {
  assertNoSymlinkComponents(root, candidate, field);
  const rootReal = fs.realpathSync(root);
  const candidateReal = fs.realpathSync(candidate);
  const difference = path.relative(rootReal, candidateReal);
  if (difference === "" || difference.startsWith("..") || path.isAbsolute(difference)) {
    throw new Error(`${field} resolves outside its allowed directory.`);
  }
  return candidateReal;
}

const ASSET_REFERENCE_PATTERN = /(\]\(|\ssrc\s*=\s*["'])(?:\.\/)?assets\/([^\s)"'<>`]+)/gi;

function extractAssetReferences(markdown: string): readonly string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(new RegExp(ASSET_REFERENCE_PATTERN.source, "gi"))) {
    const assetPath = match[2];
    if (assetPath) found.add(assetPath);
  }
  return [...found];
}

function assertSafeAssetReference(workDirectory: string, assetPath: string): string {
  if (assetPath.includes("\\")) throw new Error(`asset reference "${assetPath}" must use forward slashes.`);
  if (assetPath.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`asset reference "${assetPath}" is not a safe relative path.`);
  }
  const candidate = resolveInside(path.join(workDirectory, "assets"), assetPath, `asset "${assetPath}"`);
  if (!fs.existsSync(candidate)) throw new Error(`referenced asset is missing: assets/${assetPath}`);
  const real = realInside(path.join(workDirectory, "assets"), candidate, `asset "${assetPath}"`);
  const stat = fs.lstatSync(real);
  if (!stat.isFile()) throw new Error(`referenced asset is not a regular file: assets/${assetPath}`);
  return real;
}

/** Rewrite inline Markdown/HTML relative asset references to stable file URLs.
 * The durable scrape directory is plugin-owned corpus storage, not temporary
 * scratch space, so imported Markdown can keep pointing at those assets. */
export function rewriteCourseAssetLinks(markdown: string, workDirectory: string): string {
  return markdown.replace(
    new RegExp(ASSET_REFERENCE_PATTERN.source, "gi"),
    (whole, prefix: string, assetPath: string) => {
      const real = assertSafeAssetReference(workDirectory, assetPath);
      return `${prefix}${pathToFileURL(real).href}`;
    },
  );
}

function parseManifestArtifact(value: unknown, index: number): ManifestArtifact {
  const record = isRecord(value) ? value : {};
  const kind = record.kind;
  if (typeof kind !== "string" || !(COURSE_SCRAPE_ARTIFACT_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`artifacts[${index}].kind must be one of: ${COURSE_SCRAPE_ARTIFACT_KINDS.join(", ")}.`);
  }
  const provenance = stringArray(record.provenance, `artifacts[${index}].provenance`, 200, 1_000);
  if (provenance.length === 0) throw new Error(`artifacts[${index}].provenance must not be empty.`);
  return {
    path: text(record.path, `artifacts[${index}].path`, 500),
    name: text(record.name, `artifacts[${index}].name`, 300).trim(),
    kind: kind as CourseScrapeArtifactKind,
    description: text(record.description, `artifacts[${index}].description`, 1_000),
    provenance,
    ...(record.sourceUrls === undefined ? {} : { sourceUrls: optionalStringArray(record.sourceUrls, `artifacts[${index}].sourceUrls`, 1_000, 2_000) }),
  };
}

function validateCompletedManifest(workDirectory: string, value: unknown): {
  readonly courseTitle?: string;
  readonly artifacts: readonly ValidatedArtifact[];
  readonly stats?: CourseScrapeStats;
  readonly warnings?: readonly string[];
} {
  const record = isRecord(value) ? value : {};
  if (record.schemaVersion !== 1) throw new Error("manifest.schemaVersion must be 1.");
  if (record.status !== "complete") throw new Error('manifest.status must be "complete".');
  if (!Array.isArray(record.artifacts) || record.artifacts.length === 0) {
    throw new Error("manifest.artifacts must be a non-empty array when status is complete.");
  }
  const artifacts = record.artifacts.map(parseManifestArtifact);
  const seenPaths = new Set<string>();
  const validated: ValidatedArtifact[] = [];
  for (const [index, artifact] of artifacts.entries()) {
    if (!artifact.path.startsWith("artifacts/") || artifact.path.includes("\\")) {
      throw new Error(`artifacts[${index}].path must be a forward-slashed path under artifacts/.`);
    }
    if (artifact.path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`artifacts[${index}].path must not contain empty or parent-directory segments.`);
    }
    if (!artifact.path.endsWith(".md")) throw new Error(`artifacts[${index}].path must end in .md.`);
    if (seenPaths.has(artifact.path)) throw new Error(`duplicate artifact path: ${artifact.path}.`);
    seenPaths.add(artifact.path);
    const absolutePath = resolveInside(workDirectory, artifact.path, `artifacts[${index}].path`);
    if (!fs.existsSync(absolutePath)) throw new Error(`artifact file is missing: ${artifact.path}.`);
    const realPath = realInside(workDirectory, absolutePath, `artifacts[${index}].path`);
    const stat = fs.lstatSync(realPath);
    if (!stat.isFile()) throw new Error(`artifact is not a regular file: ${artifact.path}.`);
    if (stat.size === 0) throw new Error(`artifact is empty: ${artifact.path}.`);
    if (stat.size > MAX_SOURCE_BYTES) {
      throw new Error(`artifact ${artifact.path} is ${stat.size} bytes; the source-library limit is ${MAX_SOURCE_BYTES}.`);
    }
    const markdown = fs.readFileSync(realPath, "utf8");
    if (markdown.trim().length === 0) throw new Error(`artifact is blank: ${artifact.path}.`);
    for (const assetPath of extractAssetReferences(markdown)) {
      assertSafeAssetReference(workDirectory, assetPath);
    }
    validated.push({ ...artifact, absolutePath: realPath, markdown });
  }
  return {
    ...(record.courseTitle === undefined ? {} : { courseTitle: optionalText(record.courseTitle, "manifest.courseTitle", 300) }),
    artifacts: validated,
    ...(record.stats === undefined ? {} : { stats: parseStats(record.stats) }),
    ...(record.warnings === undefined ? {} : { warnings: optionalStringArray(record.warnings, "manifest.warnings", 100, 1_000) }),
  };
}

function progressFromManifest(job: CourseScrapeJob, value: unknown): CourseScrapeJob {
  if (!isRecord(value)) return job;
  let stats: CourseScrapeStats | undefined;
  let warnings: readonly string[] | undefined;
  let courseTitle: string | undefined;
  try {
    stats = parseStats(recordStats(value));
    warnings = optionalStringArray(value.warnings, "manifest.warnings", 100, 1_000);
    courseTitle = optionalText(value.courseTitle, "manifest.courseTitle", 300);
  } catch {
    return job;
  }
  return {
    ...job,
    ...(courseTitle === undefined ? {} : { courseTitle }),
    ...(stats === undefined ? {} : { stats }),
    ...(warnings === undefined ? {} : { warnings }),
  };
}

function recordStats(value: Record<string, unknown>): unknown {
  return value.stats;
}

function normalizeUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Course URLs must use http or https.");
  }
  parsed.hash = "";
  parsed.hostname = parsed.hostname.toLowerCase();
  return parsed.toString();
}

function normalizeInput(options: StartCourseScrapeOptions, store: LearningPathStore): CourseScrapeInput {
  const hasUrl = typeof options.url === "string" && options.url.trim().length > 0;
  const hasSource = typeof options.sourceId === "string" && options.sourceId.trim().length > 0;
  if (hasUrl === hasSource) throw new Error("Exactly one of url or sourceId is required.");
  if (hasUrl) {
    const url = normalizeUrl(options.url!.trim());
    return { type: "url", key: `url:${url}`, label: url, url };
  }
  const sourceId = options.sourceId!.trim();
  if (sourceId.length > 200) throw new Error("sourceId must be at most 200 characters.");
  const reference = store.sources().find((source) => source.sourceId === sourceId);
  return {
    type: "source",
    key: `source:${sourceId}`,
    label: reference?.name ?? sourceId,
    sourceId,
    ...(reference?.name === undefined ? {} : { sourceName: reference.name }),
  };
}

function jobDirectory(root: string, id: string): string {
  return path.join(root, id);
}

function workDirectory(root: string, id: string): string {
  return path.join(jobDirectory(root, id), COURSE_SCRAPE_WORK_DIRECTORY);
}

function manifestFilename(root: string, id: string): string {
  return path.join(workDirectory(root, id), COURSE_SCRAPE_MANIFEST_FILE);
}

function readManifest(filename: string): { readonly value?: unknown; readonly error?: string } {
  try {
    if (!fs.existsSync(filename)) return {};
    return { value: JSON.parse(fs.readFileSync(filename, "utf8")) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function responseExcerpt(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_COURSE_SCRAPE_RESPONSE_EXCERPT_CHARS);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorDetails(error: unknown): { message: string; timedOut: boolean; sessionId?: string } {
  const record = isRecord(error) ? error : {};
  return {
    message: errorMessage(error),
    timedOut: record.timedOut === true,
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
  };
}

function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(cleanup, ms);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(Object.assign(new Error("Course scrape wait cancelled."), { name: "AbortError" }));
    };
    function cleanup() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export function buildCourseScrapePrompt(options: {
  readonly input: CourseScrapeInput;
  readonly focus?: string;
  readonly continuation: boolean;
}): string {
  const sharedContract = [
    "You are the autonomous course scraping agent for LearnHarness. The current working directory is the durable job workspace. You own the crawl/extraction state; the supervising plugin owns validation and import.",
    "",
    "Required workspace contract:",
    "- Maintain `state.json` as your resumable crawl/extraction state. Write it atomically and checkpoint frequently.",
    "- Maintain `manifest.json` with schemaVersion 1 and status `in_progress`, `complete`, or `failed`. Update it as progress is made. Never mark it complete until the required scope is exhausted and all artifacts validate.",
    "- Write final Markdown corpus files under `artifacts/`. Adaptively split them by logical artifact type and size: notes/course pages, practice problems, practice solutions, assignment problems/solutions, exam problems/solutions, reference/other.",
    "- Also write the machine-readable structured practice extraction: `practice-index.json` plus one Markdown file per problem under `practice/<set-id>/<problem-id>.md`; when the source has a solution, write it separately as `practice/<set-id>/<problem-id>.solution.md`. Use lowercase letters, digits, dots, underscores or hyphens for set/problem ids. If the course genuinely has no practice material, write the index with an empty `sets` array rather than omitting it.",
    "- Every artifact must be nonempty UTF-8 Markdown, below 7.5 MiB, with a precise name, kind, description, nonempty provenance array and sourceUrls entry (when web sourced) in the manifest.",
    "- Preserve provenance: source URL or input document, page/section, chapter and problem labels/numbers where available. Machine-readable provenance entries must be specific enough for a learner to trace the artifact back to its source location.",
    "- Preserve mathematical notation as LaTeX where possible. Do not flatten math into plain text if a faithful TeX representation is available.",
    "- Download images, diagrams and other course assets into `assets/` using safe forward-slashed relative filenames (plain ASCII, no spaces or parent-directory segments). Reference them inline as relative `assets/...` links in Markdown. Include alt text, captions or concise visual descriptions when available.",
    "- Keep problem statements separate from solutions when the source separates them. Do not hide practice, assignment or exam problem sets as mere links: extract their content.",
    "- In `practice-index.json`, group problems into sets with kind `practice`, `assignment` or `exam`; include title, sectionLabel when known, nonempty provenance, sourceUrls for web-sourced material, problem labels, prompt/solution paths and any asset paths used by each problem. Prompt paths must exactly match `practice/<set-id>/<problem-id>.md` and solution paths `practice/<set-id>/<problem-id>.solution.md`.",
    "- Do not paste the whole corpus into your chat response. Your response is only a progress summary; the files are the product.",
    "- If time or context is running short, checkpoint `state.json` and `manifest.json` before stopping. The supervisor will continue you.",
    "- If the job cannot be completed, set manifest status to `failed` with a precise `error`.",
    "",
    "There is no numerical page, byte or total-time crawl cap. Completion means the defined scope is exhausted, subject to the safety rules below.",
    "- Do not bypass authentication, paywalls, robots.txt, or access controls.",
    "- Use polite per-host pacing rather than parallel aggressive fetching.",
    "- Deduplicate canonical URLs and avoid generated/calendar/query URL spaces that do not represent distinct course content.",
  ].join("\n");

  const scope = options.input.type === "url"
    ? [
        `Input course URL: ${options.input.url}`,
        "Recursive scope:",
        "- Treat the input as the course root or a page within the course. Identify the containing course boundary rather than blindly crawling the whole domain.",
        "- Recursively scrape course-local instructional pages and subpages within that boundary.",
        "- Include directly linked course assets and files: notes, practice problems, solutions, assignment/exam pages or PDFs, and important downloadable course files.",
        "- Follow external links only to depth 1: fetch the directly linked external page/file, but do not continue crawling that external site from it.",
        "- Unrelated courses, navigation pages, privacy/contact/search pages and ordinary bibliographic references are outside scope unless directly needed as course material.",
      ].join("\n")
    : [
        `Input uploaded source: ${options.input.sourceName ?? options.input.sourceId}`,
        "The converted Markdown is available at `input/source.md` inside the workspace.",
        "Deep-read the full document, adaptively split it, and extract practice/assignment/exam problems and solutions. Do not crawl links merely because they appear inside the PDF/document.",
      ].join("\n");

  const focus = options.focus?.trim()
    ? `\nLearner/path focus supplied by the Architect (use it for relevance, not to omit required course material):\n${options.focus.trim()}\n`
    : "";

  const instruction = options.continuation
    ? [
        "This is a continuation of an existing scrape. First inspect `state.json`, `manifest.json`, `practice-index.json`, `practice/`, `artifacts/` and `assets/`.",
        "Do not restart completed work or discard valid artifacts. Repair malformed state if necessary, then continue from the saved frontier/extraction position.",
        "If the manifest is already complete, verify it still satisfies the contract and stop. Otherwise continue until completion or a real failure.",
      ].join("\n")
    : "Start the course scrape now. Create the required state/manifest/practice-index/practice/artifacts/assets structure before doing substantial work.";

  return [
    sharedContract,
    "",
    scope,
    focus,
    instruction,
    "",
    "Practice index shape (JSON):",
    JSON.stringify({
      schemaVersion: 1,
      sets: [
        {
          id: "section-1-3-practice",
          title: "Rational exponents and radicals — practice",
          kind: "practice | assignment | exam",
          sectionLabel: "Section 1.3",
          provenance: ["https://source.example/section-1-3 — Problems 1–12"],
          sourceUrls: ["https://source.example/section-1-3"],
          problems: [
            {
              id: "problem-001",
              label: "1",
              prompt: "practice/section-1-3-practice/problem-001.md",
              solution: "practice/section-1-3-practice/problem-001.solution.md",
              assets: ["assets/example-diagram.png"],
            },
          ],
        },
      ],
    }, null, 2),
    "",
    "Manifest shape (JSON):",
    JSON.stringify({
      schemaVersion: 1,
      status: "in_progress",
      courseTitle: "course title when known",
      artifacts: [
        {
          path: "artifacts/example.md",
          name: "learner-visible source name",
          kind: "notes | practice_problems | practice_solutions | assignment_problems | assignment_solutions | exam_problems | exam_solutions | reference | other",
          description: "what this artifact contains",
          provenance: ["https://source.example/page — Chapter 1, Problems 1–10"],
          sourceUrls: ["https://source.example/page"],
        },
      ],
      stats: {
        pagesFetched: 0,
        filesFetched: 0,
        externalFetched: 0,
        bytesDownloaded: 0,
        assetsDownloaded: 0,
      },
      warnings: [],
      error: "only for failed status",
    }, null, 2),
  ].join("\n");
}

/** Create the durable scrape manager for one backend activation. */
export function createCourseScrapeManager(deps: CourseScrapeManagerDeps): CourseScrapeManager {
  const now = deps.now ?? (() => new Date());
  const runner = deps.runOpenCodeTask ?? runOpenCodeAcpTask;
  const root = path.join(deps.dataDirectory, COURSE_SCRAPES_DIRECTORY);
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) throw new Error(`Refusing to follow symlinked course scrape directory: ${root}`);
  if (rootStat && !rootStat.isDirectory()) throw new Error(`Course scrape path is not a directory: ${root}`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });

  const jobs = new Map<string, CourseScrapeJob>();
  const loops = new Map<string, Promise<void>>();
  const controllers = new Map<string, AbortController>();
  const listeners = new Set<(job: CourseScrapeJobSummary) => void>();
  const notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const notificationRunning = new Set<string>();
  let disposed = false;

  const notify = (job: CourseScrapeJob): void => {
    const summary = publicJob(job);
    for (const listener of [...listeners]) {
      try {
        listener(summary);
      } catch {
        // Observers cannot fail the scrape writer.
      }
    }
    try {
      deps.onJobChanged?.(summary);
    } catch {
      // Notification is not persistence.
    }
  };

  const saveJob = (job: CourseScrapeJob): CourseScrapeJob => {
    const next: CourseScrapeJob = { ...job, updatedAt: now().toISOString() };
    const filename = path.join(jobDirectory(root, next.id), COURSE_SCRAPE_JOB_FILE);
    atomicWrite(filename, `${JSON.stringify(next, null, 2)}\n`);
    jobs.set(next.id, next);
    notify(next);
    return next;
  };

  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const filename = path.join(root, entry.name, COURSE_SCRAPE_JOB_FILE);
    if (!fs.existsSync(filename)) continue;
    const parsed = parseJob(JSON.parse(fs.readFileSync(filename, "utf8")), filename);
    if (parsed.id !== entry.name) {
      throw new Error(`Course scrape job at ${filename} is corrupt: id "${parsed.id}" does not match directory "${entry.name}".`);
    }
    jobs.set(parsed.id, parsed);
  }

  const requireJob = (id: string): CourseScrapeJob => {
    const job = jobs.get(id);
    if (!job) throw new Error(`Unknown course scrape job: ${id}`);
    return job;
  };

  const notificationText = (job: CourseScrapeJob): string => {
    if (job.notification?.kind === "failed") {
      return [
        `[Background course scrape failed: ${job.courseTitle ?? job.input.label}]`,
        `Job ${job.id} failed: ${job.error ?? "Unknown error."}`,
        "Do not treat the scrape as a complete corpus. Tell the learner what happened and ask how they want to proceed before retrying or falling back to a canonical source.",
      ].join("\n");
    }
    const sources = job.importedSources ?? [];
    const lines = sources.map((source) =>
      `- ${source.name} — kind ${source.kind}, sourceId ${source.sourceId}${source.byteSize === undefined ? "" : `, ${source.byteSize} bytes`}${source.deduplicated ? " (deduplicated with an existing source)" : ""}`,
    );
    return [
      `[Background course scrape completed: ${job.courseTitle ?? job.input.label}]`,
      `Job ${job.id} completed after ${job.iterations} OpenCode iteration(s). Structured practice extraction: ${job.practiceSetCount ?? 0} set(s), ${job.practiceProblemCount ?? 0} problem(s). Imported uploaded sources:`,
      ...lines,
      ...(job.warnings?.length ? ["", "Warnings:", ...job.warnings.map((warning) => `- ${warning}`)] : []),
      "",
      "These scrape artifacts are now in the uploaded source library. Use them as the uploaded source spine, inspect their structure with list_uploaded_sources/read_uploaded_source_chunk, call list_course_scrape_practice_sets for this job when practice extraction exists, save the roadmap, then attach the extracted practice corpus with explicit set-to-node/module mappings. Do not restart the scrape unless the learner explicitly asks.",
    ].join("\n");
  };

  const deliverNotifications = (id: string): void => {
    if (disposed || notificationRunning.has(id)) return;
    const job = jobs.get(id);
    if (!job?.notification || job.notification.pendingChatIds.length === 0) return;
    notificationRunning.add(id);
    void (async () => {
      try {
        for (const chatId of job.notification!.pendingChatIds) {
          const current = jobs.get(id);
          if (!current?.notification || disposed) return;
          try {
            await deps.sendToArchitect(chatId, notificationText(current), `course-scrape-${id}-${current.notification.kind}-${chatId}`);
            const latest = jobs.get(id);
            if (!latest?.notification) continue;
            saveJob({
              ...latest,
              notification: {
                ...latest.notification,
                pendingChatIds: latest.notification.pendingChatIds.filter((candidate) => candidate !== chatId),
              },
            });
          } catch {
            // Busy or unavailable conversations are retried without consuming a new identity.
          }
        }
      } finally {
        notificationRunning.delete(id);
        const latest = jobs.get(id);
        if (!disposed && latest?.notification && latest.notification.pendingChatIds.length > 0) {
          scheduleNotificationDelivery(id, deps.notificationRetryMs ?? 5_000);
        }
      }
    })();
  };

  const scheduleNotificationDelivery = (id: string, delayMs: number): void => {
    if (disposed || notificationTimers.has(id)) return;
    const timer = setTimeout(() => {
      notificationTimers.delete(id);
      deliverNotifications(id);
    }, delayMs);
    timer.unref?.();
    notificationTimers.set(id, timer);
  };

  const markTerminal = (
    job: CourseScrapeJob,
    status: "succeeded" | "failed",
    patch: Partial<CourseScrapeJob>,
  ): CourseScrapeJob => saveJob({
    ...job,
    ...patch,
    status,
    completedAt: now().toISOString(),
    notification: {
      kind: status === "succeeded" ? "completed" : "failed",
      pendingChatIds: [...job.architectChatIds],
    },
  });

  const importCompletedManifest = (job: CourseScrapeJob, manifest: unknown): CourseScrapeJob => {
    const work = workDirectory(root, job.id);
    const completed = validateCompletedManifest(work, manifest);
    const practice = validatePracticeExtraction(work);
    if (job.input.type === "url") {
      for (const set of practice.sets) {
        if (!set.sourceUrls || set.sourceUrls.length === 0) {
          throw new Error(`practice set ${set.id} has no sourceUrls provenance for a URL scrape.`);
        }
      }
    }
    const imported: CourseScrapeImportedSource[] = [];
    for (const artifact of completed.artifacts) {
      if (job.input.type === "url" && (!artifact.sourceUrls || artifact.sourceUrls.length === 0)) {
        throw new Error(`artifact ${artifact.path} has no sourceUrls provenance for a URL scrape.`);
      }
      const rewritten = rewriteCourseAssetLinks(artifact.markdown, work);
      if (Buffer.byteLength(rewritten, "utf8") > MAX_SOURCE_BYTES) {
        throw new Error(`artifact ${artifact.path} exceeds ${MAX_SOURCE_BYTES} bytes after asset-link rewriting.`);
      }
      const saved = deps.store.saveSource({ name: artifact.name, markdown: rewritten });
      imported.push({
        sourceId: saved.reference.sourceId,
        name: saved.reference.name,
        kind: artifact.kind,
        ...(saved.reference.byteSize === undefined ? {} : { byteSize: saved.reference.byteSize }),
        deduplicated: saved.deduplicated,
      });
    }
    return markTerminal(job, "succeeded", {
      importedSources: imported,
      practiceSetCount: practice.sets.length,
      practiceProblemCount: practice.problemCount,
      ...(completed.courseTitle === undefined ? {} : { courseTitle: completed.courseTitle }),
      ...(completed.stats === undefined ? {} : { stats: completed.stats }),
      ...(completed.warnings === undefined ? {} : { warnings: completed.warnings }),
      error: undefined,
      lastError: undefined,
    });
  };

  const failJob = (job: CourseScrapeJob, message: string): CourseScrapeJob => markTerminal(job, "failed", {
    error: message.slice(0, 2_000),
    lastError: message.slice(0, 2_000),
  });

  const runLoop = async (id: string, signal: AbortSignal): Promise<void> => {
    for (;;) {
      if (disposed || deps.signal.aborted || signal.aborted) return;
      let job = requireJob(id);
      if (terminal(job)) return;
      if (job.status === "queued") {
        job = saveJob({ ...job, status: "running", startedAt: job.startedAt ?? now().toISOString() });
      }

      const work = workDirectory(root, id);
      fs.mkdirSync(work, { recursive: true, mode: 0o700 });
      const continuation = job.iterations > 0 || fs.existsSync(manifestFilename(root, id)) || fs.existsSync(path.join(work, "state.json"));
      const acp = deps.settings().opencodeAcp;
      const prompt = buildCourseScrapePrompt({
        input: job.input,
        ...(job.focus === undefined ? {} : { focus: job.focus }),
        continuation,
      });

      try {
        const result = await runner({
          prompt,
          cwd: work,
          permissionMode: "full",
          timeoutMs: MAX_OPENCODE_TIMEOUT_MS,
          ...(acp?.command === undefined ? {} : { command: acp.command }),
          ...(acp?.model === undefined ? {} : { model: acp.model }),
          ...(job.opencodeSessionId === undefined ? {} : { sessionId: job.opencodeSessionId }),
          signal,
        });

        job = requireJob(id);
        if (terminal(job)) return;
        const manifest = readManifest(manifestFilename(root, id));
        let next: CourseScrapeJob = {
          ...job,
          iterations: job.iterations + 1,
          consecutiveErrors: 0,
          opencodeSessionId: result.sessionId,
          ...(responseExcerpt(result.response) === undefined ? {} : { lastResponseExcerpt: responseExcerpt(result.response) }),
          lastToolsUsed: result.toolsUsed,
          lastError: undefined,
        };
        if (manifest.value !== undefined && isRecord(manifest.value) && manifest.value.status === "complete") {
          try {
            importCompletedManifest({ ...next }, manifest.value);
          } catch (error) {
            failJob(next, `Scrape completion manifest was invalid or import failed: ${errorMessage(error)}`);
          }
          return;
        }
        if (manifest.value !== undefined && isRecord(manifest.value) && manifest.value.status === "failed") {
          const reason = typeof manifest.value.error === "string" && manifest.value.error.trim()
            ? manifest.value.error.trim()
            : "OpenCode marked the course scrape as failed.";
          failJob(next, reason);
          return;
        }
        if (manifest.value === undefined) {
          // A turn without a parseable manifest is not crawl progress; it is an
          // OpenCode contract failure. Retry the same durable session briefly,
          // then fail rather than burning unbounded model calls in a tight loop.
          const consecutiveErrors = job.consecutiveErrors + 1;
          const reason = manifest.error
            ? `manifest.json is not parseable; OpenCode must repair it: ${manifest.error}`
            : "OpenCode ended a turn without creating manifest.json.";
          next = { ...next, consecutiveErrors, lastError: reason.slice(0, 2_000) };
          if (consecutiveErrors >= MAX_CONSECUTIVE_INFRASTRUCTURE_ERRORS) {
            failJob(next, `OpenCode repeatedly violated the scrape workspace contract. Last error: ${reason}`);
            return;
          }
          saveJob(next);
          try {
            await interruptibleSleep(Math.min(30_000, (deps.errorRetryBaseMs ?? 2_000) * 2 ** (consecutiveErrors - 1)), signal);
          } catch {
            return;
          }
          continue;
        }
        next = progressFromManifest(next, manifest.value);
        saveJob(next);
      } catch (error) {
        if (disposed || deps.signal.aborted || signal.aborted) return;
        job = requireJob(id);
        if (terminal(job)) return;
        const detail = errorDetails(error);
        let next: CourseScrapeJob = {
          ...job,
          iterations: job.iterations + 1,
          ...(detail.sessionId === undefined ? { opencodeSessionId: undefined } : { opencodeSessionId: detail.sessionId }),
          lastError: detail.message.slice(0, 2_000),
        };
        if (detail.timedOut) {
          // A timeout is normally a checkpoint boundary for a long uncapped crawl,
          // not a crawl failure. Continue the same OpenCode-owned state.
          next = { ...next, consecutiveErrors: 0 };
          saveJob(next);
          continue;
        }
        const consecutiveErrors = job.consecutiveErrors + 1;
        next = { ...next, consecutiveErrors };
        if (consecutiveErrors >= MAX_CONSECUTIVE_INFRASTRUCTURE_ERRORS) {
          failJob(next, `OpenCode could not continue after ${consecutiveErrors} consecutive infrastructure failures. Last error: ${detail.message}`);
          return;
        }
        saveJob(next);
        try {
          await interruptibleSleep(Math.min(30_000, (deps.errorRetryBaseMs ?? 2_000) * 2 ** (consecutiveErrors - 1)), signal);
        } catch {
          return;
        }
      }
    }
  };

  const sameProgress = (left: CourseScrapeJob, right: CourseScrapeJob): boolean =>
    left.courseTitle === right.courseTitle &&
    JSON.stringify(left.stats ?? null) === JSON.stringify(right.stats ?? null) &&
    JSON.stringify(left.warnings ?? null) === JSON.stringify(right.warnings ?? null);

  const ensureLoop = (id: string): void => {
    if (disposed || loops.has(id)) return;
    const job = jobs.get(id);
    if (!job || terminal(job)) return;
    const controller = new AbortController();
    controllers.set(id, controller);
    // OpenCode checkpoints manifest.json while it works. Poll that small state
    // file so the UI can show real counters during a single long ACP invocation;
    // completion/failure still only import/act through the supervised loop.
    const progressTimer = setInterval(() => {
      if (disposed || controller.signal.aborted) return;
      const current = jobs.get(id);
      if (!current || terminal(current)) return;
      const manifest = readManifest(manifestFilename(root, id));
      if (!isRecord(manifest.value) || manifest.value.status === "complete" || manifest.value.status === "failed") return;
      const progressed = progressFromManifest(current, manifest.value);
      if (!sameProgress(current, progressed)) saveJob(progressed);
    }, deps.progressPollMs ?? 2_000);
    progressTimer.unref?.();
    const promise = runLoop(id, controller.signal)
      .catch((error: unknown) => {
        if (disposed || deps.signal.aborted) return;
        try {
          const latest = requireJob(id);
          if (!terminal(latest)) failJob(latest, `Course scrape supervisor failed: ${errorMessage(error)}`);
        } catch {
          // A corrupt/missing job record is already the loudest available failure.
        }
      })
      .finally(() => {
        clearInterval(progressTimer);
        controllers.delete(id);
        loops.delete(id);
        const latest = jobs.get(id);
        if (!disposed && latest?.notification?.pendingChatIds.length) scheduleNotificationDelivery(id, 0);
      });
    loops.set(id, promise);
  };

  const abortAll = (): void => {
    for (const controller of controllers.values()) controller.abort();
  };
  deps.signal.addEventListener("abort", abortAll, { once: true });

  const service: CourseScrapeManager = {
    start(options) {
      if (disposed || deps.signal.aborted) throw new Error("The Learning Path plugin is shutting down.");
      const architectChatId = text(options.architectChatId, "architectChatId", 200);
      const input = normalizeInput(options, deps.store);
      const focus = options.focus?.trim() ? options.focus.trim().slice(0, 4_000) : undefined;
      const existing = [...jobs.values()].find((job) => job.input.key === input.key && isActive(job));
      if (existing) {
        let next = existing;
        if (!existing.architectChatIds.includes(architectChatId)) {
          next = saveJob({ ...existing, architectChatIds: [...existing.architectChatIds, architectChatId] });
        }
        ensureLoop(next.id);
        return { job: publicJob(next), deduplicated: true };
      }

      let sourceMarkdown: string | null = null;
      if (input.type === "source") {
        sourceMarkdown = deps.store.readSource(input.sourceId!);
        if (sourceMarkdown === null) throw new Error(`Unknown uploaded source: ${input.sourceId}`);
      }
      const id = randomUUID();
      const work = workDirectory(root, id);
      fs.mkdirSync(path.join(work, "artifacts"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(work, "practice"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(work, "assets"), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(work, "input"), { recursive: true, mode: 0o700 });
      if (sourceMarkdown !== null) {
        fs.writeFileSync(path.join(work, "input", "source.md"), sourceMarkdown, "utf8");
      }
      const stamp = now().toISOString();
      const created: CourseScrapeJob = {
        schemaVersion: COURSE_SCRAPE_SCHEMA_VERSION,
        id,
        input,
        architectChatIds: [architectChatId],
        ...(focus === undefined ? {} : { focus }),
        status: "queued",
        iterations: 0,
        consecutiveErrors: 0,
        createdAt: stamp,
        updatedAt: stamp,
      };
      saveJob(created);
      ensureLoop(id);
      return { job: publicJob(jobs.get(id)!), deduplicated: false };
    },

    list(architectChatId) {
      return [...jobs.values()]
        .filter((job) => architectChatId === undefined || job.architectChatIds.includes(architectChatId))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .map(publicJob);
    },

    get(id) {
      const job = jobs.get(id);
      return job ? publicJob(job) : null;
    },

    practiceExtraction(id) {
      const job = requireJob(id);
      if (job.status !== "succeeded") {
        throw new Error(`Course scrape ${id} has not completed successfully.`);
      }
      const extractionRoot = workDirectory(root, id);
      return { root: extractionRoot, extraction: validatePracticeExtraction(extractionRoot) };
    },

    cancel(id) {
      const job = requireJob(id);
      if (terminal(job)) return publicJob(job);
      const cancelled = saveJob({
        ...job,
        status: "cancelled",
        completedAt: now().toISOString(),
        notification: undefined,
      });
      controllers.get(id)?.abort();
      return publicJob(cancelled);
    },

    async waitForTerminal(id, timeoutMs = 5_000) {
      const existing = requireJob(id);
      if (terminal(existing)) return publicJob(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`Timed out waiting for course scrape ${id} to finish.`));
        }, timeoutMs);
        timer.unref?.();
        const listener = (summary: CourseScrapeJobSummary): void => {
          if (summary.id !== id) return;
          if (summary.status === "queued" || summary.status === "running") return;
          clearTimeout(timer);
          listeners.delete(listener);
          resolve(summary);
        };
        listeners.add(listener);
      });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      deps.signal.removeEventListener("abort", abortAll);
      for (const timer of notificationTimers.values()) clearTimeout(timer);
      notificationTimers.clear();
      abortAll();
      listeners.clear();
    },
  };

  for (const job of jobs.values()) {
    if (isActive(job)) ensureLoop(job.id);
    if (job.notification?.pendingChatIds.length) scheduleNotificationDelivery(job.id, 0);
  }

  return service;
}
