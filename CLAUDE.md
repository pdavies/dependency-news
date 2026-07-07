# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`dependency-news` is a CLI tool that discovers dependency updates from `package.json`, fetches changelogs from GitHub, and uses OpenAI to summarize changes. It can also run without `package.json` if all dependencies are specified with explicit versions (e.g., `wrangler@4.42`).

## Commands

- `npm run build` — clean `dist/` and compile (`tsc -p tsconfig.build.json`, which excludes tests so they don't ship in the published package; `tsconfig.json` keeps them for the editor)
- `npm run typecheck` — typecheck the whole project including tests, no emit
- `npm test` — run tests (Vitest, single run)
- `npm run test:watch` — run tests in watch mode
- `npm run dev` — TypeScript watch mode
- `npm start` — run the compiled CLI

## Architecture

Pipeline architecture where data flows through typed stages:

```
CLI (bin/dependency-news.ts) — Commander.js entry point, orchestrates the pipeline
  → dependency-discovery.ts — reads package.json, returns Dependency[]
  → version-resolver.ts — queries npm registry, returns PackageWithVersion[]
  → changelog-finder.ts — GitHub releases API with CHANGELOG.md fallback, returns PackageWithChangelog[]
  → llm-summarizer.ts — two-stage structured LLM summarization, returns PackageWithSummary[]
  → output-formatter.ts — color-coded terminal output sorted by semver severity
```

Each stage extends the previous type (defined in `src/types.ts`): `Dependency` → `PackageWithVersion` → `PackageWithChangelog` → `PackageWithSummary`.

### LLM summarization design

Summaries are structured data (`ChangeItem[]`: description, category, importance, version), not free text. The summarizer pipeline:

1. `changelog-preprocessor.ts` — deterministic cleanup (strips dependabot bumps, "New Contributors", docs/chore commits, link URLs), splits into per-release sections, packs sections into ~8k-char chunks; beyond the cap (`--max-lookback`, default 8) the oldest chunks are dropped, as old changes are most likely superseded
2. `summary-budget.ts` — computes target item count and output token cap from changelog size, versions elapsed, and semver jump
3. `llm-summarizer.ts` — two stages with a deliberate separation of concerns: the **extract** stage (one LLM call per chunk) does *pure extraction* — list every user-facing change, no net-change reasoning; the **reduce** stage (one call) reasons about the net effect across versions. Reduce returns an **id-only plan** (`{merges:[{ids,keep}], drop:[]}`) referencing the candidates by index — it never re-emits item text, so it can't corrupt a description and costs almost no output tokens. The merge (collapse a group to its `keep` item, escalated to the group's most severe category/importance) and the top-N selection are applied in code, not by the model. The reduce prompt asks only for the semantic judgments a model is good at: which candidates are the same change (paraphrases, or one requirement/feature evolved to its final state) and which net to nothing (added then reverted). Reduce runs whenever more than one chunk, more than one released version, or more items than the budget are in scope — so net-change reasoning isn't lost on a single small chunk spanning several versions; it is skipped only for a single-version, within-budget changelog where there is nothing to reduce
4. `structured-summary.ts` — strict `json_schema` definitions are the single source of truth for field semantics: every property carries a `description` and the enums are explained there (built once from `CATEGORY_GUIDE`/`IMPORTANCE_GUIDE`), so the prompts never restate the shape. Also: lenient response coercion (`coerceChangeItems`, `coerceReductionPlan`), `applyReductionPlan`, dedupe/sort, and code-side budget enforcement (`enforceItemBudget`, breaking/security always survive). Each item carries an `introduced` field (where the fixed problem first appeared, transcribed from the notes); `dropIntraRangeFixes()` then deterministically deletes fix/security items whose problem was introduced within the upgrade range — mini models transcribe versions reliably but apply interval reasoning unreliably, so this elision lives in code, not prompts (and is therefore *not* asked of the model in the reduce prompt)

Incomplete coverage is never silent: each summary carries a `SummaryCoverage` (chunks attempted/failed, oldest version considered, lookback clamp, truncated versions) and the formatter renders warnings for partial extraction failures, for the lookback boundary ("Only looked as far back as vX"), and for releases whose notes exceeded one chunk and were cut at the limit ("Release notes too large to read fully: vX").

### Extraction caching

`llm-cache.ts` caches extraction results on disk so overlapping runs only pay for releases they haven't seen. The cache unit is the **release, never the chunk**: chunk boundaries are char-packed from the newest end, so any new release re-phases every boundary — chunks have no identity across runs, while a release's notes are immutable and keyed by (package, version). Reads happen per-section *before* LLM chunks are formed (only misses get packed into calls); writes attribute a chunk's items back to its releases via each item's transcribed `version` field (unattributable items file under the chunk's newest release — over-reported, never lost; ambiguous or versionless sections are never cached; empty results are cached explicitly so quiet releases aren't re-extracted). This is also why the extraction prompt must stay range-independent — a cached entry has to be valid for any future upgrade window — and why reduce (inherently range-relative) is not cached, though the `extract/` stage directory leaves room for a `reduce/` sibling.

Layout: `~/.dependency-news/cache/extract/v<promptVersion>/<model>/<package>/<version>.json` — one self-describing, hand-editable JSON file per release. Invalidation is two-mechanism: a per-entry hash of the section text (catches edited notes and preprocessing changes) plus `EXTRACTION_PROMPT_VERSION` (bump when the extraction prompt/schema changes meaning; stale version trees are deleted on open). Hackable by layout, not flags: delete a file/dir to force re-extraction, edit `items` to override the LLM (edits survive because the hash covers input text, not items). All cache I/O is best-effort and never affects results; diagnostics go to the debug log's `'cache'` channel.

`--max-lookback` caps **fresh LLM extraction** (its purpose is cost control), not coverage: releases beyond the window that are already cached still contribute, but only contiguously — the walk down history stops at the first uncached release so "Only looked as far back as vX" stays truthful. Consequence: coverage can vary with cache warmth. `SummaryCoverage.totalChunks` counts LLM-attempted chunks only (a fully-cached package reports 0/0); `clampedByLookback` is set only when something was actually excluded.

The summarizer relies on `json_schema` structured outputs unconditionally (every major provider supports it or an isomorphic equivalent). The one runtime compat fallback is dropping `temperature` if the model rejects `temperature: 0`. Its retry decision is based on what each attempt actually sent, not the shared flag — calls run concurrently, so when the rejection is first discovered every in-flight request gets it and each must retry, not just the first to fail. A response that still won't parse (e.g. truncated output) gets one corrective retry.

Key details:
- ES modules (`"type": "module"`) — imports use `.js` extensions even for `.ts` source files
- `changelog-finder.ts` handles monorepo repos by parsing scoped release tags (e.g., `foo@4.0.0`, `@scope/foo@1.0.0`); it paginates the releases API (100/page, 20-page backstop) until a page is entirely at or below the target package's current version — a lone old-line maintenance release (e.g. `wrangler@3.114.x` between `4.x` releases) doesn't stop pagination, and GitHub's 1000-result listing cap (422 past page 10) is treated as end-of-listing
- For stable-to-stable upgrades, prerelease tags (e.g. `v13.0.0-0`) are filtered out of the changelog range: their notes are repeated in the final release, so including both duplicates content and misattributes changes to the prerelease. Prereleases are kept when an upgrade endpoint is itself a prerelease, or when only prereleases exist in the range
- Config cascades: env vars (`DEP_NEWS_OPENAI_KEY`, `DEP_NEWS_GITHUB_TOKEN`) → `.dependency-news.json` in cwd → home dir → CLI flags
- `--all` flag bypasses LLM summarization entirely, showing raw changelogs
- `--debug [file]` enables diagnostic logging to a file (default `dependency-news-debug.log`; each run appends under its own timestamped header, keeping prior runs). `debug-logger.ts` is the **general** mechanism: a subsystem-agnostic `DebugLogger` whose entries carry a `channel` ('llm', and future 'github'/'changelog'/…), optional `label`, `message`, and optional multi-line `detail`; `scope(channel)` binds the channel so a subsystem doesn't repeat its name. `llm-debug.ts` is the **LLM case**: `createLlmDebugLogger(general)` wraps the general logger, owns the `ChatCompletion` formatting (full prompt, response with token usage + `finish_reason`, errors), and emits ordinary entries on the `'llm'` channel. The CLI builds one general logger and the summarizer specializes it internally (`SummarizerOptions.debug: DebugLogger` → wrapped to `LlmContext.debug: LlmDebugLogger`). This is the only way to recover the cause behind a "⚠ Partial summary" notice: those per-chunk extraction failures are otherwise swallowed by `Promise.allSettled` and surface only as a `SummaryCoverage.failedChunks` count. To add logging for another subsystem, accept a `DebugLogger`, call `.scope('name')`, and emit entries — no new plumbing. Logging is failure-tolerant and never affects results
- LLM calls are capped at 4 concurrent across all packages (`concurrency.ts`)
- Tests inject a fake LLM via `SummarizerOptions.createCompletion` — no live API calls in the suite
