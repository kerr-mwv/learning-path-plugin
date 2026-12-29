# Companion-provided node attachments

Status: proposal only. Refs #24.

## Build on Companion API v1

[Companion API v1](../companion-api.md) already gives other plugins stable path and node IDs and a read-only view of Learning Path data. Keep that reader unchanged. Add an optional, versioned Markdown offer format so companions can propose candidate attachments without write access to the Learning Path store. Native session attachments are deferred until a public SDK API supports them.

## Example: `learnharness-wikipedia`

[`learnharness-wikipedia`](https://github.com/GGabrielDev/learnharness-wikipedia) already produces Markdown attachments for ordinary LearnHarness chats. It is an example producer, not a dependency. For a node on plate tectonics, it could export an article package with article links and attribution; the companion still has to implement exporting this JSON format.

## Proposed offer format (v1)

Behind a default-off setting, the learner opens a path's Workspace and selects a local JSON file exported by another tool. This is a file-based exchange, **not** a cross-plugin call or a native chat attachment.

Example (IDs must name a current path and node):

```json
{
  "version": 1,
  "pathId": "my-path",
  "nodeId": "my-node",
  "producer": "example.wikipedia",
  "items": [{
    "id": "article-123",
    "title": "Example article",
    "markdown": "# Article\nContent...",
    "sourceUrl": "https://en.wikipedia.org/wiki/Example",
    "attribution": "Wikipedia contributors, CC BY-SA; see source URL for revision and authors"
  }]
}
```

Package rules:
- Maximum package size is 1 MiB, with at most 20 entries.
- Inline Markdown avoids resolving companion-supplied local paths.
- Entries require stable producer-scoped `id`, nonblank `title`, `markdown`, and nonblank `attribution`; optional `sourceUrl` must be HTTP(S).
- Producer identity in the imported JSON is self-declared, not verified, and is shown as such in the preview.

## Destination and attribution across resync

Imported entries become **node-linked notes** (`kind: "note"`, linked to the target `nodeId`), **not** `sources`, so imported material does not automatically become tutor input unless the learner explicitly treats it as such.

Attribution, producer, offer item ID, and optional source URL are written directly into the editable Markdown note body. Because workspace resync (`workspace.resync`) only parses known frontmatter fields (`id`, `kind`, `title`, `addedAt`, `links`) and preserves the note body verbatim, attribution survives normal resyncs without adding new manifest or frontmatter schema fields. Notes remain learner-owned: editing or deleting that attribution block in the note also edits or removes its provenance.

## Deduplication per node

Each imported note receives a deterministic UUID-shaped workspace item `id` derived from `(pathId, nodeId, producer, entry.id)`. That `id` lives in the note frontmatter and manifest, so it survives workspace resyncs, title/body edits, and relinking:

- Re-importing an entry with the same `(pathId, nodeId, producer, entry.id)` is reported as `existing` and skipped without overwriting, even if the offer changed or the learner edited the note.
- Importing the same material into a **different** `nodeId` (or path) produces a different item `id` and is allowed.
- To offer a new revision as a separate note, a producer must use a new `entry.id`; this format does not auto-update existing notes.
- If the learner deletes an imported note, that item `id` is gone and the entry may be imported again.
- Relinking an imported note does not change its original import `id`.

## Validation and partial-batch semantics

All package, destination (`pathId`/`nodeId`), and selection validation runs before any writes. Cancelling or failing validation leaves the workspace unchanged.

After confirmation, the store is resynced first (so externally edited notes retain their import identities), and selected entries are written individually. The result reports one status per selected item:

- `imported` — saved as a new node-linked note.
- `existing` — skipped because the deterministic item `id` is already present.
- `failed` — could not be written (with an error message).

A failure on one entry does not roll back earlier successes. Retrying the same package reports earlier successes as `existing` and attempts failed entries again. Because the ordinary workspace store writes content files and the manifest separately rather than as a transactional batch, an interruption or filesystem error may require a workspace resync and inspection before retrying.

## What to verify during implementation (#24)

- With the feature setting off, no import action appears; Companion API v1 reader and demo remain unchanged.
- Valid Wikipedia-style offer imports as node-linked notes retaining attribution and source URL across workspace resync, and remains after the companion is disabled.
- Cancelling, invalid/oversized packages, HTTP(S)-invalid URLs, and deleted target paths/nodes fail cleanly without writes.
- Re-importing skips existing items on the same node without overwriting learner edits, allows the same entry on another node, and allows re-import after deletion.
- Partial-batch failure preserves earlier imports, reports per-item outcomes, and retries cleanly without duplicates.
