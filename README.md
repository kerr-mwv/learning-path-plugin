# Learning Paths — LearnHarness plugin

Build and follow a pedagogical learning path on a textbook, course or
uploaded corpus. A persistent **Path Architect** conversation designs the path;
each node opens native **Teaching** and **Practice** child chats that report
progression, errors and advisory pivots back to the path.

This is a LearnHarness Community plugin (`apiVersion: 1`, id `learning-path`,
`minAppVersion 0.6.0`).
## The framework

Most self-directed study fails in one of two ways: unstructured wandering
between disconnected tutorials and chats, or an LLM-generated syllabus that
invents its sequence, skips prerequisites and mistakes reading explanations for
understanding. This plugin separates the **path** (curriculum architecture,
grounded in a real source) from the **sessions** (first-principles teaching and
practice), and connects them with a light diagnostic loop. Every Architect and
child-chat prompt follows seven principles:

1. **Canonical source grounding.** Every path is anchored to a source spine:
   1–2 reputable textbooks, courses or specifications, or a book you upload.
   Every node carries a chapter/section anchor. No invented curricula.
2. **A proactive six-type node taxonomy.** `holistic`, `concept`, `contrast`,
   `skill`, `checkpoint` and `bridge` nodes (see [Node taxonomy](#node-taxonomy)).
   Structural maps and contrasts are built into the baseline path, before
   confusion sets in, not only after a failure.
3. **Advisory-only adaptation.** The path never rewrites itself. When a topic
   genuinely is not sticking, an agent proposes a bounded pivot (a bridge,
   contrast or skill node) with its diagnosis; you accept, discuss or dismiss it.
4. **Light pre-reading and loose priming.** Nodes point to a short skim before
   deep study, and a session may open with a motivating puzzle. Never a gate.
5. **Interleaving at three scales.** Variations within a session, earlier nodes
   pulled into later ones, and integrative checkpoints across modules that do
   not name the tools they need.
6. **Generative artifacts with stated reasons.** Producing a micro-program,
   relational map, blank-page encoding, derivation or retrieval cue beats
   nodding along in chat. Artifacts are configurable, and the UI always says why
   one is recommended.
7. **Ungated progression, zero scheduling.** `unstarted → in_progress →
   consolidated`, any node at any time, no hours, streaks or dates. Mistakes are
   logged by cognitive root cause and travel forward as watchpoints.

[`FRAMEWORK.md`](./FRAMEWORK.md) gives the full rationale for each principle and
a glossary of every term the plugin uses.

## Installation

### Download a release (no build tools needed)

Requirements: LearnHarness 0.6.0 or later.

1. Download `learning-path-<version>.zip` from the
   [latest release](https://github.com/kerr-mwv/learning-path-plugin/releases/latest).
2. Open **Settings → Community plugins** in LearnHarness to find your plugins
   directory.
3. Unzip the archive into that directory. It contains `learning-path/dist/`, so
   you end up with `<plugins-directory>/learning-path/dist/manifest.json`.
4. Refresh Community plugins and enable **Learning Paths**.

To update, delete `learning-path/dist/` and unzip the new release in its place.
Never delete `learning-path/data/`: it holds your paths and settings. Restart
LearnHarness to load the new version.

### Build from source

Requirements: LearnHarness 0.6.0 or later, Node.js 24 and npm.

```sh
git clone https://github.com/kerr-mwv/learning-path-plugin.git
cd learning-path-plugin
npm ci
npm run build              # bundles dist/ only
npm run install:local -- "<plugins-directory>"
```

`<plugins-directory>` is the path shown in **Settings → Community plugins**.
The command builds first, then installs to
`<plugins-directory>/learning-path/dist/`:

```text
learning-path/
  dist/
    manifest.json
    main.js        # browser ES module
    backend.cjs    # Node CommonJS, built-ins external
    styles.css
  data/            # persistent, host-owned; never distributed
```

Refresh Community plugins after a first install and enable **Learning Paths**.
Restart LearnHarness to load updated code into an already-running app.

### Updating safely

`install:local` replaces only the installed `dist/` directory and preserves the
sibling `data/` directory, source files and enablement choices. It stages the
complete replacement before moving the old `dist/` aside and restores it if the
replacement fails. It refuses symlinked roots/entries, an already-present
`dist/data/`, and non-distributable `data/`, `node_modules/`, `.git/` or
credential files inside the package.

The build writes only `dist/`. It refuses a symlinked `dist/` and a misplaced
`dist/data/`, and never touches a sibling `data/` directory. At runtime the
plugin writes through the host-provided `ctx.dataDirectory`:
`paths/<pathId>.json`, `settings.json`, `architect.json` and `sources/`. It leaves
host-reserved `agents/`, `tasks/` and `usage.jsonl` alone, refuses newer or
corrupt records instead of wiping them, and never deletes native chats or
Knowledge Graph records.

## Workflow

1. **Create a Path.** Open the Path Hub, choose an Architect model and optional
   thinking level in the composer (or leave it on the configured default), then
   send your first message. The conversation is created on send, so the model
   choice is applied before the Architect starts. All Architect conversations share
   one model: choosing a different one in **Create a Path** switches it for every
   conversation's later messages, and is refused while an Architect run is in progress. Give it a goal and your background. A source is optional: the Architect can choose reputable
   primary references, or you can name one or upload a PDF/UTF-8 book converted locally
   to Markdown. For uploads, it uses the contents and chapter structure to align nodes
   with reading, rather than requiring a full-book read before drafting. For new paths,
   the Architect supplies a short semantic draft; the plugin builds IDs, timestamps,
   progression, empty state lists and interleaving before validation. To refine, the
   Architect reads the current outline and its ids with `get_learning_path`; progress,
   child chats, errors and pivots already recorded on existing nodes are never
   overwritten by a draft. Large drafts can use a single JSON-string tool argument if
   nested tool arguments fail to serialize.
   The Architect
   shows streaming text, tool activity and reasoning when the model exposes it.
   Set `LEARNING_PATH_DEBUG=1` in the LearnHarness backend environment for
   metadata-only Architect lifecycle logs (no prompts or uploaded text). The Architect proposes
   modules and typed nodes with chapter/section anchors.
2. **Follow the tree.** Modules → nodes → child chats. Select a node to see its
   goal, canonical anchor, light pre-reading pointer, interleaved prior nodes,
   artifact recommendation, progression and error watchpoints.
3. **Study in child chats.** *Start Teaching Chat* or *Start Practice Chat*
   creates a native session, stages a tailored opening brief and opens it. Linked
   sessions get `learning_path_*` tools that read the brief and write progress,
   errors and advisory pivots. Unlinked sessions get no tools at all.
4. **Keep your own material in the Workspace.** Select a node and use the
   **Add Note** button in its Workspace section to file your own Markdown —
   pasted from your editor and stored exactly as written, never reformatted.
   Link or unlink a note to the node you are viewing; delete items you no longer
   want. A child session's brief lists the material linked to its node by kind
   and title only, and reads the full text through the bounded
   `learning_path_read_workspace_item` tool — so the brief stays small no matter
   how much you file. When a session actually produces its node's recommended
   artifact, it saves the full text with `learning_path_save_artifact` — it
   appears in the Workspace linked to the node, with the session that made it.
   Agents can never create, edit, link or delete your items.

   Documents come in through the same conversion pipeline wherever you are:
   **Add to workspace** beside the Architect's upload converts a PDF or text
   file and files it in the selected path's Workspace, linked `grounds` to the
   nodes you pick; or drop files onto the Workspace pane's filing strip (its
   **Select from computer…** button opens the same flow for a picked file).
   Only the strip takes a drop — the pane's list and the path surfaces behind
   it never do, so the two drop intents never clash. The document is stored
   once in your source library — hash-deduplicated — and the Workspace entry
   references it; nothing is copied into the workspace.
   The Architect's refinement context lists node-linked material by title only
   and reads a filed document through the same bounded chunk tool it uses for
   any uploaded source.
5. **Record what happened.** Progression is ungated:
   `unstarted → in_progress → consolidated`. Log mistakes by cognitive root
   cause; unresolved entries travel forward as watchpoints. If a topic genuinely
   is not sticking, the agent may suggest a bounded detour; you accept, discuss
   or dismiss it. The path is never restructured silently.
6. **Tune defaults.** Settings → Learning Paths configures artifact defaults per
   node type (with the framework's justification), experimental graph-informed
   tutoring (default off), the Architect model/thinking preference, and safe path
   deletion. A path can also be deleted straight from the Path Hub's Paths
   overview — the trashcan at a card's foot opens a dialog that names exactly
   what goes (the path record, its workspace, orphaned converted uploads) and
   what stays (native chats, Knowledge Graph records). Saving a new Architect model while an
   Architect run is in progress never cancels it; the model applies once the run
   finishes.
7. **Export a path.** Use **Export Path** in the Path Hub, or **Export JSON** /
   **Export Markdown** beside a path in Settings → Learning Paths. JSON is a
   validated, pretty-printed copy of the complete path record. Markdown is a
   readable document with the goal, progress, source spine, modules, nodes,
   anchors, effective artifacts, child sessions, error ledger, pivot
   suggestions and — when the path has one — its Workspace, with your notes
   carried verbatim. Both download locally; exporting never changes the path or
   any native chat.
8. **Scrape a course (experimental).** If OpenCode ACP is enabled, ask the
   Architect to scrape a course URL. It delegates crawling to OpenCode, imports
   validated Markdown artifacts into your source library, and — when the course
   has practice problems — imports them as a structured practice corpus. Track
   progress in the Architect pane's scrape status strip.
9. **Work through practice problems.** When a path has a practice corpus, open
   the **Practice** screen in the Path Hub to see worksheets of extracted
   problems. In a linked Practice chat, the tutor can list sets, read problems,
   and update problem states as you work through them.

There is deliberately **no scheduling**: no hours, days, streaks or completion
dates. Any node can be opened at any time.

## Experimental learner-first map revisiting

Enable **Settings → Learning Paths → Offer learner-first earlier-map revisits**
only if linked Teacher sessions should optionally revisit an earlier relational
map after the learner makes the current map first. The learner may supply an
earlier map and explain what to keep, change or connect before feedback;
declining or lacking one continues normally. The setting is off by default,
separate from graph-informed tutoring, and does not apply to Practice, Prober,
skill/bridge or non-relational sessions.

The guidance is delivered only through the private `learning_path_get_brief`
agent response. It never enters the learner-visible `sessions.prepare` prompt.
The plugin does not scrape transcripts, treat `artifactNote` as a full map, add
map storage, write the native graph or create a consolidation gate.

## Experimental graph-informed tutoring

Enable **Settings → Learning Paths → Use graph context for teaching and practice**
only if you want linked teaching/practice agents to use recorded prior knowledge
when choosing questions. It is off by default on `experimental`; turning it off
removes graph search and graph-context instructions on subsequent turns. Normal
unlinked sessions, the prober, and the Path Architect are unchanged.

The agent asks before revealing connections. It checks recall rather than treating
graph presence as mastery, prefers unlabelled transfer problems, and provides
feedback only after the learner attempts. For relational maps, the learner draws
first and the agent reviews afterward; `skill` and `bridge` units use the graph
only for recall and watchpoints. This adds no links, review UI, graph writes,
progression rules, or automatic path changes.

The Path Architect always has a `search_prior_learning` tool (regardless of the
graph-tutoring setting) that searches the knowledge graph for propositions from
prior sessions and paths. When designing or refining a path, the Architect can
use it to discover what the learner already knows, avoid re-teaching mastered
material, and identify prerequisite gaps. Results include provenance (which
sessions touched each proposition). Graph presence is not mastery — the
Architect is instructed to treat results as hints to verify with the learner.

## Pedagogy profiles and target depth

Settings → Learning Paths → Pedagogy configures a **pedagogy profile** and
**target depth** that shape how the Architect designs paths and how child
sessions pitch their teaching.

**Profiles:**

| Profile | Epistemic stance | Artifact preference |
| --- | --- | --- |
| `default` | Framework defaults | Catalog recommendation |
| `axiomatic` | First principles, deductive from definitions | `derivation_trace`, `encoding_exercise` |
| `model_conditional` | When models apply and break | Contrast nodes, boundary exploration |
| `mechanistic` | Step-by-step how things work | `micro_code`, `derivation_trace` |
| `applied_quant` | Quantitative problems, real applications | `micro_code`, numeric checkpoints |

**Target depths:** `L2` (familiar), `L3` (working), `L4` (fluent), `L5` (expert).
Depth shapes node complexity, artifact expectations, and checkpoint difficulty.

An optional **familiarity hint** (e.g. "some calculus, no proof experience")
calibrates the starting point. A path can override the plugin-level pedagogy
settings. The Architect applies the profile silently — it shapes design
decisions without being mentioned to the learner.

## Graph-derived watchpoint suggestions

The Node Inspector can search the knowledge graph for propositions relevant to
the selected node and offer them as **advisory watchpoint suggestions**. Each
suggestion shows the proposition statement and a rationale. The learner can
**accept** (converts to a `cue_failure` error-ledger entry that travels forward
as a watchpoint) or **dismiss** (marks the suggestion dismissed, changes
nothing). Suggestions are deduplicated — already-suggested or already-in-ledger
propositions are not re-offered.

**Intentional delivery boundary:** the opening brief from `sessions.prepare` is
staged as a learner-visible user message. It therefore never contains retrieved
graph propositions, even when enabled. Agent-only context is added when a linked
teacher/practice agent calls `learning_path_get_brief`. A separate bounded,
read-only `learning_path_search_graph` tool handles relevant detours. Compact tool
cards do not display the retrieved text in the normal transcript. This is a
prompt/delivery safeguard, not a security boundary against a learner inspecting
raw tool messages, or a guarantee that an LLM will never disclose a connection.

Retrieval uses the public `ctx.learning.graph().propositions` projection, not
transcripts or graph-file reads. It matches the unit title, goal and source anchor
against statements and recorded aliases, across all recorded sessions/paths.
Propositions recorded exclusively in the active chat are excluded before ranking;
mixed, other-source and unknown provenance remain eligible. Title, goal and
source anchor each have a separate bounded query budget so long goals cannot hide
the anchor. Each search scans at most 10,000 propositions and returns at most five, with statements
capped at 600 characters and ids at 128. Query text is bounded; matching text and
alias counts are capped. The initial SDK graph snapshot is still complete because
the API has no pagination. Matches are lexical hints, not semantic equivalence;
unrecorded paraphrases can be missed and homonyms can be false matches.

Missing, empty or unavailable graphs leave the normal brief and tool list
unchanged. A retained search tool also fails softly if access disappears or the
setting is disabled. Turning the setting off cannot retract context already
received earlier in an ongoing conversation; start a fresh session to exclude
that history entirely.

## Experimental OpenCode ACP delegation

Enable **Settings → Learning Paths → OpenCode ACP agency** to let the Path
Architect, linked Teaching/Practice sessions, and optionally normal LearnHarness
chats delegate complex tasks to an external [`opencode acp`](https://opencode.ai)
process. It is off by default.

When enabled, agents gain a delegation tool (`opencode_delegate` for the
Architect, `learning_path_opencode_delegate` for linked child sessions) that
spawns `opencode acp` as a subprocess and speaks JSON-RPC 2.0 over stdio. The
agent can ask OpenCode to do web research, read URLs, inspect codebases, run
commands, or any other task that benefits from a full coding agent with tool
access.

**Configuration** (Settings → Learning Paths → OpenCode ACP agency):

| Setting | Default | What it does |
| --- | --- | --- |
| Enabled | off | Master switch for all OpenCode delegation |
| Command | auto-detect | Binary name/path; omitted auto-detects `opencode` or `~/.opencode/bin/opencode` |
| Working directory | path workspace | Default cwd for OpenCode sessions |
| Model | host default | OpenCode model config id (e.g. `provider/model`) |
| Permission mode | `full` | `full`, `workspace`, or `read_only` — authority granted to delegated sessions |
| Enable for Architect | on | Allow the Path Architect to delegate |
| Enable for child sessions | on | Allow linked Teaching/Practice sessions to delegate |
| Enable for normal sessions | on | Allow unlinked LearnHarness chats to delegate |

**Safety model:** the plugin validates the OpenCode binary exists and is
executable before enabling. Permission modes constrain what the delegated
session can do. Timeouts are bounded (default 300s, max 600s). Responses are
capped at 24,000 characters. The plugin never passes credentials to OpenCode —
it inherits the host environment.

## Experimental course scraping

The Architect gains a `start_course_scrape` tool that delegates durable,
resumable course ingestion to OpenCode. Give it a URL (e.g. a university course
page) or a previously uploaded source, and OpenCode crawls the site, extracts
Markdown artifacts (notes, practice problems, assignments, exams, references),
and imports validated results into the plugin's source library.

**How it works:**

1. The Architect calls `start_course_scrape` with a URL or source id and an
   optional focus string.
2. The plugin creates a durable job record under `course-scrapes/<jobId>/` and
   spawns OpenCode to crawl the target.
3. OpenCode owns the crawl frontier and extraction decisions, writing Markdown
   files and a `manifest.json` into the job's `work/` directory.
4. On completion, the plugin validates the manifest, imports accepted artifacts
   into the source library (hash-deduplicated), rewrites asset links, and
   notifies the Architect conversation.
5. If a `practice-index.json` is present, the plugin validates and imports
   structured practice sets into the path's practice corpus (see below).

**Job lifecycle:** `queued → running → succeeded | failed | cancelled`. Jobs
survive plugin restarts; the Architect can check status with
`get_course_scrape_status` and cancel with `cancel_course_scrape`. The
Architect pane shows a live status strip with progress cards.

**Safety model:** only validated Markdown artifacts enter the source corpus.
The plugin validates every file path (no traversal, no symlinks), every
artifact kind, and every practice extraction before import. OpenCode can be
flexible in how it crawls, but the plugin is strict about what it accepts.

## Structured practice corpus

When a course scrape produces a `practice-index.json`, the plugin imports
structured practice sets into a per-path practice corpus stored under
`practice-corpora/<pathId>/`. Each set contains real problems extracted from
the course, with prompts, optional solutions, and assets.

**Practice set kinds:** `practice`, `assignment`, `exam`.

**Problem states:** `unattempted → attempted → solved | needs_review`. States
are tracked per problem with attribution (learner or tutor) and optional notes.

**Linked session tools:**

| Tool | Availability | What it does |
| --- | --- | --- |
| `learning_path_list_practice_sets` | All linked turns | List practice sets accessible from the current node |
| `learning_path_read_practice_problem` | All linked turns | Read a problem's prompt, assets, and (for tutors) solution |
| `learning_path_update_practice_problem` | Linked practice sessions only | Update a problem's state (`attempted`, `solved`, `needs_review`) |

**Path Hub integration:** the Path Hub shows a **Practice** screen with a
worksheet view of each set. Problems render with their prompts, assets are
inlined (images up to 3 MiB), and state is visible at a glance. Practice sets
are targeted at either a single node or a module checkpoint.

**Extraction format:** see [
`docs/practice-extraction.md`](./docs/practice-extraction.md) for the
`practice-index.json` contract that OpenCode writes and the plugin validates.

## Node taxonomy

| Type | Purpose | Typical artifact |
| --- | --- | --- |
| `holistic` | Structural map: how the ideas in a module fit together | Relational map / diagram |
| `concept` | One load-bearing idea from first principles | Micro-code, encoding exercise, derivation trace |
| `contrast` | Explicit boundary between confusable ideas | Relational map, compare/contrast matrix |
| `skill` | Brief procedural fluency, idiom or heuristic | Micro-code, derivation trace, retrieval cue |
| `checkpoint` | Mixed synthesis problems with no topic labels | Micro-code or derivation trace |
| `bridge` | Bounded repair of one missing prerequisite | Whatever fits the gap; keep it short |

`holistic` and `contrast` nodes are placed proactively in the baseline path, not
only after a learner fails.

## Artifacts

Reading an explanation creates an illusion of competence; producing an artifact
forces retrieval. Artifacts are configurable globally, per path and per node,
including conversation-only (`none`). The UI always shows why a type is
recommended.

| Type | Best for | Why |
| --- | --- | --- |
| `micro_code` | Algorithms, math, systems | A runnable case exposes hidden assumptions and edge cases |
| `relational_map` | `holistic`, `contrast` | Forces explicit node/edge labels instead of vague association |
| `encoding_exercise` | `concept`, `contrast` | Blank-page reconstruction builds durable retrieval paths |
| `derivation_trace` | `concept`, `skill` | Verifies step-by-step causal continuity without the book's scaffolding |
| `retrieval_cue` | Definitions, `skill` | Crystallises atomic hooks after comprehension |
| `none` | Any | Conversation-only study when an artifact would be ceremony |

## Error ledger and pivots

Errors use five root causes, never numeric grades: `misconception`,
`discrimination_error`, `prerequisite_gap`, `procedural_slip`, `cue_failure`.
Each entry can be resolved or annotated with a reflection note. A pending
**Pivot Suggestion** proposes a `bridge`, `contrast` or `skill` node with its
diagnosis; only the learner can accept it. Dismissing it changes nothing.

## Workspace

Every path has one Workspace: your own material for that path — notes now,
more kinds later — listed in a flat ledger, newest last. It is navigational
inventory: honest counts, no unread markers, no "new" badges, and no scheduling
semantics of any kind. Notes are Markdown stored verbatim (the ledger's manifest
is an index; the files under `workspaces/` are the truth), items can link to
nodes you choose, and deleting a path deletes its workspace. Child sessions see
linked items by kind and title only; the full text is available to them through
a bounded chunked read tool. A session that produces its node's recommended
artifact can save the full text as a `session_artifact` item linked
`produced_by` to that node, provenance `session:<chatId>`; the Node Inspector
shows saved artifacts with their originating session, and map-revisit briefs
cite saved relational maps instead of asking for a redraw from memory. Agents
never create, edit, link or delete learner items, and saving an artifact is
never a gate: progression and revisits work identically without one.

Documents are the Workspace's generalized uploads: **Add to workspace** in the
Architect pane, or a PDF/text file delivered through the Workspace pane's
filing strip (dropped there or picked with **Select from computer…**), converts
the file to Markdown (the same pipeline, with the same notices) and files it as
a `source` item linked `grounds` to the nodes you pick in the pane's node
picker. `sources/` stays the single global store — the ledger entry references
the source's id and never copies content — so re-uploading the same file reuses
the stored copy and never files it twice.

The pane itself stays honest and navigable: item kinds read as small icons
(hover carries the word), an expanded row previews its body in place, the
floating window's **Expand** stretches the ledger across the whole window —
pinned below the header so its own bar stays clickable — and **Open folder**
reveals the selected path's workspace directory in your computer's file
manager (`workspace.openDirectory`; the folder materializes on demand, and
an empty workspace opens too). An item that owns a content file can also
leave the list: **Open in editor…** hands the file to the OS
(`workspace.openItem`), which opens your chosen application — prompting for
one wherever no default is registered — and whatever the editor writes back
lands through the ledger's resync. A `source` references the global library
and offers no such affordance.

## Project layout

| Path | What |
| --- | --- |
| `src/domain.ts` | Validated schema, node types, artifact catalog, settings, pedagogy profiles |
| `src/framework.ts` | Architect system prompt and child-session brief builder |
| `src/store.ts` | Versioned atomic JSON store under `ctx.dataDirectory` |
| `src/export.ts` | Deterministic JSON/Markdown path exports and browser download |
| `src/architect-agent.ts` | Persistent Path Architect definition and server tools |
| `src/backend.ts` | RPC handlers, events, native bridge and activation lifecycle |
| `src/view/path-hub.ts` | Path Hub: header, roadmap lanes, Architect pane, Node Inspector |
| `src/view/workspace-pane.ts` | Workspace ledger pop-out pane: flat list, kind icons, notes, links, filing strip (drop/pick), in-place previews, open-in-editor, deletion |
| `src/view/*` | Architect chat, inspector, error ledger, pivots, dialogs, tool cards |
| `src/settings.ts` | Artifact defaults, graph-tutoring opt-in, Architect model, safe path deletion |
| `src/graph-context.ts` | Bounded read-only proposition matching and shared graph-tutoring rules |
| `src/opencode-acp.ts` | OpenCode ACP client: JSON-RPC 2.0 over stdio for delegating complex tasks |
| `src/course-scraper.ts` | Durable, resumable course ingestion supervised by the plugin, crawled by OpenCode |
| `src/practice-corpus.ts` | Per-course structured practice corpora: storage, worksheet rendering, state tracking |
| `src/practice-extraction.ts` | Validation contract for `practice-index.json` and referenced files |
| `scripts/build.mjs` | Guarded esbuild bundle into `dist/` |
| `scripts/install-plugin-local.mjs` | Portable local installer |
| `scripts/check-sdk.mjs` | Typecheck preflight for the external SDK types |
| `tests/` | Node test runner; public-API host doubles, no model or network |

## Development

```sh
npm test                              # full suite (Node.js 24 runs the TypeScript directly)
node --test tests/lifecycle.test.ts   # one file
npm run typecheck                     # tsc --noEmit, strict mode
npm run build
```

For manual Knowledge Graph and graph-informed tutoring tests, seed the
synthetic Velora fixture into a **dev/scratch data directory** (never your real
one — the seed script requires an explicit `--data-dir` and refuses the real
data directory without `--allow-real-data`):

```sh
npm run seed:graph -- --data-dir /path/to/dev/data
npm run unseed:graph -- --data-dir /path/to/dev/data
```

See [`fixtures/velora/README.md`](./fixtures/velora/README.md)
for the dataset, the expected matches and the branch/install steps.

The plugin only imports types from the LearnHarness plugin API, so building
and testing need nothing beyond `npm ci`. Typechecking needs those types, which
are distributed with the LearnHarness plugin SDK rather than in this repository:
copy the SDK's `types` folder to `.sdk/` (it is git-ignored). `npm run
typecheck` explains this if the folder is missing.

| Suite | Covers |
| --- | --- |
| `domain`, `framework` | Schema validation, prompt/brief invariants, no scheduling language |
| `store` | Atomic writes, corrupt/future-version refusal, source dedupe |
| `backend`, `diagnostics`, `session-rpc` | Architect lifecycle, RPC writes, watchpoints, pivots, settings, deletion, prior-learning graph search, watchpoint suggestions |
| `native-bridge`, `tool-renderers` | Zero tools for unlinked chats; brief/progress/error/pivot delivery |
| `path-hub*`, `session-*`, `error-ledger`, `pivot-banner`, `settings-page` | View lifecycle, tree, dialogs, session launch/link/navigation |
| `build` | `dist/` layout, manifest, symlink and `dist/data` refusal |
| `lifecycle` | Enable/disable/re-enable idempotency, late async fencing, host-owned Escape, `install:local` preserving `data/` |
| `opencode-acp` | ACP client: initialize, session lifecycle, prompt/cancel, permission handling, timeout/abort |
| `course-scraper` | Job lifecycle, manifest validation, source import, asset rewriting, restart/cancel |
| `practice-corpus`, `practice-integration` | Corpus storage, extraction validation, worksheet rendering, state updates, path deletion cleanup |
| `path-hub-practice` | Practice screen, worksheet view, set listing, problem state display |

All UI tests mount the real views against recorded host primitives and an
in-memory backend. No model request, network call or browser page is involved.

## License

[AGPL-3.0-only](./LICENSE), the same license as the LearnHarness plugin SDK.
