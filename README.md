# dependency-news

A CLI tool to discover and summarize dependency updates from your `package.json` file — or from explicit `name@version` arguments, with no `package.json` required. Use entirely at your own risk.

## Features

- 🔍 Discovers dependencies from `package.json`, or accepts them as arguments
- 📡 Resolves latest versions from npm registry
- 📝 Finds changelogs from GitHub releases or CHANGELOG.md files
- 🤖 Summarizes changes using OpenAI's LLM into structured, categorized items (breaking / security / deprecation / feature / fix / performance), sized to the scale of the upgrade — breaking and security changes are always kept

## Installation and usage

Run `npx dependency-news` from a project containing a `package.json` to summarize updates for every dependency.

### Checking specific dependencies

Pass one or more dependency names as positional arguments to limit the run to those packages:

```bash
npx dependency-news wrangler vitest
```

### Checking dependencies without a `package.json`

If you specify an explicit version for *every* argument with `name@version`, the tool skips reading `package.json` entirely:

```bash
npx dependency-news wrangler@4.42 @scope/pkg@1.2.3
```

Partial versions are accepted and normalized (`4.42` → `4.42.0`, `4` → `4.0.0`). If you mix bare names with `name@version`, bare names are still looked up in `package.json`.

### Controlling LLM cost for big upgrades

When a dependency is many versions behind, its combined changelog can be very large. `--max-lookback <n>` caps how much of it is processed: changelog data is summarized in chunks of roughly 8,000 characters, newest first, and anything beyond `n` chunks (default 8) is skipped. Older entries are the first to be dropped, since the oldest changes in a long range are the most likely to have been superseded by later releases.

```bash
npx dependency-news --max-lookback 4   # cheaper, less history
npx dependency-news --max-lookback 20  # more complete coverage of large upgrades
```

When the cap kicks in, the report says how far back it looked (e.g. "Only looked as far back as v4.74.0"). The report also warns if parts of a changelog failed to summarize, so a partial result is never presented as a complete one.

## Configuration

### API Keys

#### OpenAI API Key

You can provide your OpenAI API key in one of two ways:

1. **Environment variable** (recommended):

   ```bash
   export DEP_NEWS_OPENAI_KEY=your-api-key-here
   ```

2. **Config file**:
   Create a `.dependency-news.json` file. Don't check it in to your repo! (Will change this to live in e.g. `~/.config` soon...)

   ```json
   {
     "openai": {
       "apiKey": "your-api-key-here"
     }
   }
   ```

#### GitHub Token

A GitHub token is essential for packages with more than a few dependencies.

You can provide your GitHub token in one of two ways:

1. **Environment variable** (recommended):

   ```bash
   export DEP_NEWS_GITHUB_TOKEN=your-github-token-here
   ```

2. **Config file**:

   ```json
   {
     "github": {
       "token": "your-github-token-here"
     }
   }
   ```

**Creating a GitHub token:**

Go to https://github.com/settings/personal-access-tokens. Your token doesn't need any scopes unless you have private dependencies.
