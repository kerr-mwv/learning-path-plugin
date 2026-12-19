/** OpenCode ACP (Agent Client Protocol) client for delegating complex tasks.
 *
 * Speaks newline-delimited JSON-RPC 2.0 over stdio to `opencode acp`:
 * - `initialize` (protocolVersion 1)
 * - `session/new` / `session/load`
 * - optional `session/set_config_option` (model selection)
 * - `session/prompt` with `session/update` progress & `session/request_permission` handling
 * - `session/cancel` + clean process teardown on abort or timeout.
 *
 * Uses Node built-ins only; accepts an injected `spawn` seam for tests.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenCodePermissionMode } from "./domain.ts";

export const DEFAULT_OPENCODE_TIMEOUT_MS = 300_000;
export const MAX_OPENCODE_TIMEOUT_MS = 600_000;
export const MAX_OPENCODE_RESPONSE_CHARS = 24_000;
const PROBE_TIMEOUT_MS = 12_000;

export interface OpenCodeModelOption {
  readonly value: string;
  readonly name: string;
}

export interface OpenCodeProbeResult {
  readonly available: boolean;
  readonly command: string | null;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly currentModel?: string;
  readonly models: readonly OpenCodeModelOption[];
  readonly error?: string;
}

export interface OpenCodeRunOptions {
  readonly prompt: string;
  readonly cwd: string;
  readonly permissionMode: OpenCodePermissionMode;
  readonly command?: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Test seam: replace `node:child_process` `spawn`. */
  readonly spawnProcess?: typeof spawn;
}

export interface OpenCodeRunResult {
  readonly sessionId: string;
  readonly stopReason: string;
  readonly response: string;
  readonly truncated: boolean;
  readonly toolsUsed: readonly string[];
}

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface PermissionOption {
  readonly optionId?: unknown;
  readonly name?: unknown;
  readonly kind?: unknown;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the OpenCode executable from an explicit setting, PATH, or common user bin locations. */
export function resolveOpenCodeCommand(configured?: string): string | null {
  const custom = configured?.trim();
  const home = os.homedir();
  const fallbackDirs = [
    path.join(home, ".opencode", "bin"),
    path.join(home, ".local", "bin"),
    "/usr/local/bin",
    "/usr/bin",
  ];
  const pathDirs = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (custom) {
    if (custom.includes("/") || custom.includes("\\")) {
      const resolved = path.resolve(custom);
      return isExecutableFile(resolved) ? resolved : null;
    }
    for (const dir of [...pathDirs, ...fallbackDirs]) {
      const candidate = path.join(dir, custom);
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  const names = process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"];
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInsideDirectory(root: string, target: string): boolean {
  const base = path.resolve(root);
  const resolved = path.resolve(base, target);
  const relative = path.relative(base, resolved);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function toolIsReadOnly(toolCall: Record<string, unknown>): boolean {
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.toLowerCase() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title.toLowerCase() : "";
  if (["read", "search", "fetch", "think", "switch_mode"].includes(kind)) return true;
  if (["edit", "write", "delete", "move", "execute"].includes(kind)) return false;
  return /^(read|list|glob|grep|search|web|fetch|find|inspect|view)\b/i.test(title);
}

function toolPathsStayInsideWorkspace(toolCall: Record<string, unknown>, cwd: string): boolean {
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  for (const loc of locations) {
    if (isRecord(loc) && typeof loc.path === "string" && !isInsideDirectory(cwd, loc.path)) {
      return false;
    }
  }
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (rawInput) {
    for (const key of ["path", "filePath", "file", "directory", "cwd", "targetPath"]) {
      const value = rawInput[key];
      if (typeof value === "string" && value.trim().length > 0 && !isInsideDirectory(cwd, value)) {
        return false;
      }
    }
  }
  return true;
}

/** Decide an ACP `session/request_permission` response according to the configured authority. */
export function resolvePermissionOutcome(
  params: unknown,
  permissionMode: OpenCodePermissionMode,
  cwd: string,
): { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" } } {
  const record = isRecord(params) ? params : {};
  const options = Array.isArray(record.options) ? (record.options as PermissionOption[]) : [];
  const toolCall = isRecord(record.toolCall) ? record.toolCall : {};

  const allowOption =
    options.find((opt) => opt.kind === "allow_always" && typeof opt.optionId === "string") ??
    options.find((opt) => opt.kind === "allow_once" && typeof opt.optionId === "string") ??
    options.find((opt) => typeof opt.optionId === "string" && /allow/i.test(String(opt.name ?? opt.optionId)));

  const rejectOption =
    options.find((opt) => opt.kind === "reject_once" && typeof opt.optionId === "string") ??
    options.find((opt) => opt.kind === "reject_always" && typeof opt.optionId === "string") ??
    options.find((opt) => typeof opt.optionId === "string" && /reject|deny/i.test(String(opt.name ?? opt.optionId)));

  let permitted = false;
  if (permissionMode === "full") {
    permitted = true;
  } else if (permissionMode === "read_only") {
    permitted = toolIsReadOnly(toolCall);
  } else {
    permitted = toolIsReadOnly(toolCall) || toolPathsStayInsideWorkspace(toolCall, cwd);
  }

  if (permitted && allowOption && typeof allowOption.optionId === "string") {
    return { outcome: { outcome: "selected", optionId: allowOption.optionId } };
  }
  if (rejectOption && typeof rejectOption.optionId === "string") {
    return { outcome: { outcome: "selected", optionId: rejectOption.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

class AcpSessionClient {
  private readonly proc: ReturnType<typeof spawn>;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private stderrChunks: string[] = [];
  private readonly onNotification: (method: string, params: unknown) => void;
  private readonly onRequest: (method: string, params: unknown) => unknown | Promise<unknown>;

  constructor(
    binary: string,
    cwd: string,
    hooks: {
      onNotification: (method: string, params: unknown) => void;
      onRequest: (method: string, params: unknown) => unknown | Promise<unknown>;
      spawnProcess?: typeof spawn;
    },
  ) {
    this.onNotification = hooks.onNotification;
    this.onRequest = hooks.onRequest;
    const spawner = hooks.spawnProcess ?? spawn;
    this.proc = spawner(binary, ["acp"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    this.proc.stdout?.on("data", (chunk: Buffer | string) => {
      this.buffer += chunk.toString();
      let newlineIndex: number;
      while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newlineIndex).trim();
        this.buffer = this.buffer.slice(newlineIndex + 1);
        if (line.length > 0) this.handleLine(line);
      }
    });

    this.proc.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString().trim();
      if (text.length > 0 && this.stderrChunks.length < 20) {
        this.stderrChunks.push(text.slice(0, 500));
      }
    });

    this.proc.on("error", (error) => {
      this.failAll(new Error(`Failed to launch OpenCode ACP ("${binary}"): ${error.message}`));
    });

    this.proc.on("close", (code, signal) => {
      this.closed = true;
      const detail = this.stderrChunks.length > 0 ? ` (${this.stderrChunks.join(" | ")})` : "";
      this.failAll(
        new Error(
          `OpenCode ACP exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail}.`,
        ),
      );
    });
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!isRecord(message)) return;

    const hasId = typeof message.id === "number" || typeof message.id === "string";
    const hasMethod = typeof message.method === "string";

    if (hasId && !hasMethod && typeof message.id === "number") {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (isRecord(message.error)) {
        const errMsg =
          typeof message.error.message === "string"
            ? message.error.message
            : "OpenCode ACP returned an error.";
        waiter.reject(new Error(errMsg));
      } else {
        waiter.resolve(message.result);
      }
      return;
    }

    if (hasMethod && hasId) {
      void Promise.resolve(this.onRequest(message.method as string, message.params)).then(
        (result) => {
          this.write({ jsonrpc: "2.0", id: message.id, result });
        },
        (error) => {
          this.write({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        },
      );
      return;
    }

    if (hasMethod) {
      this.onNotification(message.method as string, message.params);
    }
  }

  private write(payload: Record<string, unknown>): void {
    if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Process closed mid-write; close listener handles pending waiters.
    }
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("OpenCode ACP connection is closed."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error("OpenCode ACP session closed."));
    try {
      this.proc.stdin?.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // Ignore exit races.
    }
    const forceTimer = setTimeout(() => {
      try {
        if (!this.proc.killed) this.proc.kill("SIGKILL");
      } catch {
        // Ignore already exited.
      }
    }, 400);
    forceTimer.unref?.();
  }
}

function extractModels(result: unknown): {
  currentModel?: string;
  models: OpenCodeModelOption[];
} {
  if (!isRecord(result) || !Array.isArray(result.configOptions)) {
    return { models: [] };
  }
  const modelConfig = result.configOptions.find(
    (entry) => isRecord(entry) && (entry.id === "model" || entry.category === "model"),
  );
  if (!isRecord(modelConfig)) return { models: [] };
  const currentModel =
    typeof modelConfig.currentValue === "string" ? modelConfig.currentValue : undefined;
  const options = Array.isArray(modelConfig.options) ? modelConfig.options : [];
  const models: OpenCodeModelOption[] = [];
  for (const option of options) {
    if (!isRecord(option) || typeof option.value !== "string") continue;
    models.push({
      value: option.value,
      name: typeof option.name === "string" ? option.name : option.value,
    });
  }
  return { ...(currentModel === undefined ? {} : { currentModel }), models };
}

/** Check whether `opencode acp` can start and list its available ACP models. */
export async function probeOpenCodeAcp(options: {
  readonly command?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly spawnProcess?: typeof spawn;
} = {}): Promise<OpenCodeProbeResult> {
  const binary = options.spawnProcess
    ? (options.command?.trim() || "opencode")
    : resolveOpenCodeCommand(options.command);
  if (!binary) {
    return {
      available: false,
      command: null,
      models: [],
      error: options.command?.trim()
        ? `OpenCode executable "${options.command.trim()}" was not found.`
        : "OpenCode executable was not found in PATH or ~/.opencode/bin/opencode.",
    };
  }

  const cwd = options.cwd?.trim() || process.cwd();
  const client = new AcpSessionClient(binary, cwd, {
    onNotification: () => {},
    onRequest: (method) => {
      if (method === "session/request_permission") {
        return { outcome: { outcome: "cancelled" } };
      }
      throw new Error(`Unsupported ACP request during probe: ${method}`);
    },
    spawnProcess: options.spawnProcess,
  });

  const timer = setTimeout(() => client.dispose(), PROBE_TIMEOUT_MS);
  timer.unref?.();
  const onAbort = () => client.dispose();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const init = await client.request<Record<string, unknown>>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const session = await client.request<Record<string, unknown>>("session/new", {
      cwd,
      mcpServers: [],
    });
    const agentInfo = isRecord(init.agentInfo) ? init.agentInfo : {};
    const { currentModel, models } = extractModels(session);
    return {
      available: true,
      command: binary,
      ...(typeof agentInfo.name === "string" ? { agentName: agentInfo.name } : {}),
      ...(typeof agentInfo.version === "string" ? { agentVersion: agentInfo.version } : {}),
      ...(currentModel === undefined ? {} : { currentModel }),
      models,
    };
  } catch (error) {
    return {
      available: false,
      command: binary,
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    client.dispose();
  }
}

/** Run one delegated task through `opencode acp` and return a bounded summary. */
export async function runOpenCodeAcpTask(options: OpenCodeRunOptions): Promise<OpenCodeRunResult> {
  if (options.signal?.aborted) {
    throw new Error("OpenCode ACP delegation cancelled before starting.");
  }
  const binary = options.spawnProcess
    ? (options.command?.trim() || "opencode")
    : resolveOpenCodeCommand(options.command);
  if (!binary) {
    throw new Error(
      options.command?.trim()
        ? `OpenCode executable "${options.command.trim()}" was not found.`
        : "OpenCode executable was not found in PATH or ~/.opencode/bin/opencode.",
    );
  }

  const cwd = options.cwd.trim() || process.cwd();
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? DEFAULT_OPENCODE_TIMEOUT_MS, 5_000),
    MAX_OPENCODE_TIMEOUT_MS,
  );
  const responseParts: string[] = [];
  const toolsSeen = new Set<string>();
  let activeSessionId: string | null = null;
  // `session/load` replays earlier session updates before the new prompt starts.
  // Those are transcript history, not output from this invocation.
  let collectSessionUpdates = false;

  const client = new AcpSessionClient(binary, cwd, {
    onNotification: (method, params) => {
      if (!collectSessionUpdates || method !== "session/update" || !isRecord(params)) return;
      const update = isRecord(params.update) ? params.update : null;
      if (!update) return;
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const content = isRecord(update.content) ? update.content : null;
        const text =
          content && typeof content.text === "string"
            ? content.text
            : typeof update.text === "string"
              ? update.text
              : null;
        if (text) responseParts.push(text);
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const title = typeof update.title === "string" ? update.title.trim() : "";
        const toolKind = typeof update.kind === "string" ? update.kind.trim() : "";
        const label = title || toolKind;
        if (label) toolsSeen.add(label.slice(0, 120));
      }
    },
    onRequest: (method, params) => {
      if (method === "session/request_permission") {
        return resolvePermissionOutcome(params, options.permissionMode, cwd);
      }
      throw new Error(`Unsupported ACP client request: ${method}`);
    },
    spawnProcess: options.spawnProcess,
  });

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    if (activeSessionId) client.notify("session/cancel", { sessionId: activeSessionId });
    client.dispose();
  }, timeoutMs);
  timeout.unref?.();

  const onAbort = () => {
    if (activeSessionId) client.notify("session/cancel", { sessionId: activeSessionId });
    client.dispose();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });

    let sessionResult: Record<string, unknown>;
    if (options.sessionId?.trim()) {
      const targetId = options.sessionId.trim();
      sessionResult = await client.request<Record<string, unknown>>("session/load", {
        sessionId: targetId,
        cwd,
        mcpServers: [],
      });
      activeSessionId =
        typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : targetId;
    } else {
      sessionResult = await client.request<Record<string, unknown>>("session/new", {
        cwd,
        mcpServers: [],
      });
      activeSessionId =
        typeof sessionResult.sessionId === "string" ? sessionResult.sessionId : null;
    }

    if (!activeSessionId) {
      throw new Error("OpenCode ACP did not return a sessionId.");
    }

    if (options.model?.trim()) {
      const { currentModel } = extractModels(sessionResult);
      if (currentModel !== options.model.trim()) {
        await client.request("session/set_config_option", {
          sessionId: activeSessionId,
          configId: "model",
          value: options.model.trim(),
        });
      }
    }

    collectSessionUpdates = true;
    const promptResult = await client.request<Record<string, unknown>>("session/prompt", {
      sessionId: activeSessionId,
      prompt: [{ type: "text", text: options.prompt }],
    });

    const fullText = responseParts.join("").trim();
    const truncated = fullText.length > MAX_OPENCODE_RESPONSE_CHARS;
    const response = truncated
      ? `${fullText.slice(0, MAX_OPENCODE_RESPONSE_CHARS)}\n\n[Truncated after ${MAX_OPENCODE_RESPONSE_CHARS} characters; pass sessionId "${activeSessionId}" to ask OpenCode for specific details.]`
      : fullText;

    return {
      sessionId: activeSessionId,
      stopReason:
        typeof promptResult?.stopReason === "string" ? promptResult.stopReason : "end_turn",
      response,
      truncated,
      toolsUsed: [...toolsSeen].slice(0, 40),
    };
  } catch (error) {
    if (timedOut) {
      const failure = new Error(`OpenCode ACP task timed out after ${Math.round(timeoutMs / 1000)}s.`) as Error & {
        timedOut?: boolean;
        sessionId?: string;
      };
      failure.timedOut = true;
      if (activeSessionId) failure.sessionId = activeSessionId;
      throw failure;
    }
    if (options.signal?.aborted) {
      throw new Error("OpenCode ACP delegation cancelled.");
    }
    if (activeSessionId && error instanceof Error) {
      (error as Error & { sessionId?: string }).sessionId ??= activeSessionId;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
    client.dispose();
  }
}
