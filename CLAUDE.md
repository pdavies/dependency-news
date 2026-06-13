# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`dependency-news` is a CLI tool that discovers dependency updates from `package.json`, fetches changelogs from GitHub, and uses OpenAI to summarize changes. It can also run without `package.json` if all dependencies are specified with explicit versions (e.g., `wrangler@4.42`).

## Commands

- `npm run build` — compile TypeScript (`tsc`)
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
3. `llm-summarizer.ts` — **extract** stage: one LLM call per chunk extracting to JSON (reliable on mini models); **reduce** stage: one call that merges duplicates (including paraphrases), applies net-change rules, and selects top-N by an importance rubric. Reduce is skipped when a single chunk already fits the budget — which is why the net-change rules (`netChangeRules()`) appear in BOTH prompts: a fix for a bug/vulnerability introduced within the upgrade range, a feature added then removed, a requirement changed twice (keep final state only), experimental→stable (final state only). The fix-for-introduced-bug rule works from the fix item alone, since changelogs never announce a bug's introduction
4. `structured-summary.ts` — strict JSON schema for OpenAI structured outputs, lenient response coercion, dedupe/sort, and code-side budget enforcement (breaking/security items always survive). Each item carries an `introduced` field (where the fixed problem first appeared, transcribed from the notes); `dropIntraRangeFixes()` then deterministically deletes fix/security items whose problem was introduced within the upgrade range — mini models transcribe versions reliably but apply interval reasoning unreliably, so the elision judgment lives in code, not prompts

Incomplete coverage is never silent: each summary carries a `SummaryCoverage` (chunks attempted/failed, oldest version considered, lookback clamp) and the formatter renders warnings for partial extraction failures and for the lookback boundary ("Only looked as far back as vX").

API-compat fallbacks are discovered at runtime and shared across a run: `json_schema` → `json_object` → plain JSON parsing; `temperature` is dropped if the model rejects it.  Retry decisions are based on what each attempt actually sent, not the shared flags — calls run concurrently, so when a fallback is first discovered every in-flight request gets the same rejection and each must retry. Invalid JSON gets one corrective retry.

Key details:
- ES modules (`"type": "module"`) — imports use `.js` extensions even for `.ts` source files
- `changelog-finder.ts` handles monorepo repos by parsing scoped release tags (e.g., `foo@4.0.0`, `@scope/foo@1.0.0`); it paginates the releases API (100/page, 20-page backstop) until a page is entirely at or below the target package's current version — a lone old-line maintenance release (e.g. `wrangler@3.114.x` between `4.x` releases) doesn't stop pagination, and GitHub's 1000-result listing cap (422 past page 10) is treated as end-of-listing
- For stable-to-stable upgrades, prerelease tags (e.g. `v13.0.0-0`) are filtered out of the changelog range: their notes are repeated in the final release, so including both duplicates content and misattributes changes to the prerelease. Prereleases are kept when an upgrade endpoint is itself a prerelease, or when only prereleases exist in the range
- Config cascades: env vars (`DEP_NEWS_OPENAI_KEY`, `DEP_NEWS_GITHUB_TOKEN`) → `.dependency-news.json` in cwd → home dir → CLI flags
- `--all` flag bypasses LLM summarization entirely, showing raw changelogs
- LLM calls are capped at 4 concurrent across all packages (`concurrency.ts`)
- Tests inject a fake LLM via `SummarizerOptions.createCompletion` — no live API calls in the suite
