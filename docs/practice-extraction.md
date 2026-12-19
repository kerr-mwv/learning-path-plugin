# Practice Extraction Format

When a course scrape produces structured practice problems, OpenCode writes a
`practice-index.json` file and accompanying Markdown files into the job's
`work/` directory. The plugin validates this contract before importing anything
into the learner's practice corpus.

## Directory layout

```text
work/
  practice-index.json          # The extraction contract (this document)
  practice/
    <setId>/
      <problemId>.md           # Problem prompt (Markdown)
      <problemId>.solution.md  # Optional solution (Markdown)
  assets/
    <asset files>              # Images, diagrams, etc.
```

## `practice-index.json`

```json
{
  "schemaVersion": 1,
  "sets": [
    {
      "id": "week1-practice",
      "title": "Week 1 Practice Problems",
      "kind": "practice",
      "sectionLabel": "Chapter 3",
      "provenance": ["https://course.edu/week1", "https://course.edu/week1/problems"],
      "sourceUrls": ["https://course.edu/week1"],
      "problems": [
        {
          "id": "prob1",
          "label": "Problem 1: Derivatives",
          "prompt": "practice/week1-practice/prob1.md",
          "solution": "practice/week1-practice/prob1.solution.md",
          "assets": ["assets/diagram.png"]
        }
      ]
    }
  ],
  "problemCount": 1
}
```

## Field reference

### Root

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | Yes | Must be exactly `1` |
| `sets` | `PracticeSetExtraction[]` | Yes | Array of practice sets |
| `problemCount` | `number` | Yes | Total problems across all sets |

### PracticeSetExtraction

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Lowercase letters, digits, dots, underscores, hyphens; max 100 chars |
| `title` | `string` | Yes | Max 300 chars |
| `kind` | `"practice" \| "assignment" \| "exam"` | Yes | One of the three set kinds |
| `sectionLabel` | `string` | No | Max 200 chars; e.g. "Chapter 3", "Week 1" |
| `provenance` | `string[]` | Yes | Non-empty; max 500 entries, 1000 chars each; URLs or descriptions of where problems came from |
| `sourceUrls` | `string[]` | No | Max 1000 entries, 2000 chars each |
| `problems` | `PracticeProblemExtraction[]` | Yes | Array of problems; ids must be unique within the set |

### PracticeProblemExtraction

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Same pattern as set id; must be unique within the set |
| `label` | `string` | Yes | Max 120 chars; short human-readable label |
| `prompt` | `string` | Yes | Must be exactly `practice/<setId>/<problemId>.md` |
| `solution` | `string` | No | Must be exactly `practice/<setId>/<problemId>.solution.md` |
| `assets` | `string[]` | No | Max 100 entries; each must start with `assets/`, use plain ASCII path chars without spaces, max 300 chars |

## Validation rules

The plugin enforces all of the following before importing:

1. **Schema version** must be exactly `1`.
2. **No path traversal** — all paths must be relative, forward-slashed, with no
   `..` or empty segments.
3. **No symlinks** — no path component may be a symbolic link.
4. **Files must exist** — every referenced prompt, solution, and asset file
   must exist, be a regular file, and be non-empty.
5. **Prompt path convention** — `prompt` must be exactly
   `practice/<setId>/<problemId>.md`.
6. **Solution path convention** — `solution`, when present, must be exactly
   `practice/<setId>/<problemId>.solution.md`.
7. **Asset path convention** — assets must live under `assets/` and use plain
   ASCII path characters without spaces.
8. **Unique ids** — set ids must be unique across the extraction; problem ids
   must be unique within their set.
9. **Non-empty provenance** — every set must have at least one provenance
   entry.

If any rule fails, the entire extraction is rejected. Nothing is partially
imported.

## Import behavior

On successful validation:

1. Each set is copied into the path's practice corpus at
   `practice-corpora/<pathId>/corpus.json`.
2. Problem/solution Markdown files and assets are copied into
   `practice-corpora/<pathId>/files/`.
3. Each set is targeted at a node or module checkpoint in the path (determined
   by the Architect's scrape focus or subsequent curation).
4. The Architect conversation is notified of the import with set and problem
   counts.

## Example

See [`tests/practice-integration.test.ts`](../tests/practice-integration.test.ts)
for a complete working example of a valid extraction, and
[`src/practice-extraction.ts`](../src/practice-extraction.ts) for the
validator implementation.
