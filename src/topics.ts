/** Live notification topics shared by the backend and the Path Hub view.
 *
 * This module is deliberately pure: both bundles import it, so it must never
 * pull in Node built-ins or browser globals. Notifications are live hints only;
 * consumers refetch authoritative state (`paths.get`, `architect.get`) on receipt
 * and after `ctx.onResync`.
 */
import type { PluginAgentSnapshot } from "learnharness-plugin-api";

export const EVENT_PATHS_CHANGED = "paths-changed";
export const EVENT_SOURCES_CHANGED = "sources-changed";
export const EVENT_WORKSPACE_CHANGED = "workspace-changed";
export const EVENT_ARCHITECT_CHANGED = "architect-changed";
export const EVENT_SETTINGS_CHANGED = "settings-changed";
export const EVENT_SCRAPES_CHANGED = "course-scrapes-changed";
export const EVENT_PRACTICE_CHANGED = "practice-changed";

/** `architect.progress` result: one conversation's live state without its
 * committed history, so stream ticks do not resend the whole conversation.
 * `messageCount` tells the view whether its cached history is still current. */
export interface ArchitectProgress {
  id: string;
  status: PluginAgentSnapshot["status"];
  error?: string;
  pending: PluginAgentSnapshot["pending"];
  updatedAt: string;
  messageCount: number;
  partial?: PluginAgentSnapshot["partial"];
}

/** Serializable course-scrape status read by the Architect pane. The backend
 * owns the authoritative record; this projection intentionally excludes local
 * workspace paths and OpenCode session ids. */
export interface CourseScrapeJobView {
  readonly id: string;
  readonly input: {
    readonly type: "url" | "source";
    readonly label: string;
    readonly url?: string;
    readonly sourceId?: string;
    readonly sourceName?: string;
  };
  readonly architectChatIds: readonly string[];
  readonly status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  readonly iterations: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly courseTitle?: string;
  readonly stats?: {
    readonly pagesFetched?: number;
    readonly filesFetched?: number;
    readonly externalFetched?: number;
    readonly bytesDownloaded?: number;
    readonly assetsDownloaded?: number;
  };
  readonly warnings?: readonly string[];
  readonly importedSources?: readonly {
    readonly sourceId: string;
    readonly name: string;
    readonly kind: string;
    readonly byteSize?: number;
    readonly deduplicated: boolean;
  }[];
  readonly practiceSetCount?: number;
  readonly practiceProblemCount?: number;
  readonly error?: string;
  readonly lastError?: string;
}
