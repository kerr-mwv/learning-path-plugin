/** Native tool names shared by the backend bridge and the frontend renderers.
 *
 * Pure runtime constants only: both bundles import this module, so it must not
 * touch Node built-ins, the store or browser globals.
 */
export const LEARNING_PATH_TOOL_NAMES = [
  "learning_path_get_brief",
  "learning_path_update_progress",
  "learning_path_log_error",
  "learning_path_suggest_pivot",
  "learning_path_read_workspace_item",
  "learning_path_save_artifact",
] as const;

/** Structured practice tools available to every linked tutor turn. */
export const LEARNING_PATH_PRACTICE_TOOL_NAMES = [
  "learning_path_list_practice_sets",
  "learning_path_read_practice_problem",
] as const;

/** State writes are limited to linked practice sessions. */
export const LEARNING_PATH_PRACTICE_UPDATE_TOOL_NAME = "learning_path_update_practice_problem";

export const GRAPH_SEARCH_TOOL_NAME = "learning_path_search_graph";

export const OPENCODE_ARCHITECT_TOOL_NAME = "opencode_delegate";

export const OPENCODE_CHILD_TOOL_NAME = "learning_path_opencode_delegate";

export const COURSE_SCRAPE_ARCHITECT_TOOL_NAME = "start_course_scrape";

/** Architect-only: search the knowledge graph for prior learning. */
export const ARCHITECT_GRAPH_SEARCH_TOOL_NAME = "search_prior_learning";

/** Pivots proposed from a child session are limited to surgical repairs. */
export const CHILD_PIVOT_TYPES = ["bridge", "contrast", "skill"] as const;
