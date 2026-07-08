#!/usr/bin/env node

import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { createInterface } from 'readline';
import { discoverDependencies } from '../src/dependency-discovery.js';
import { resolveLatestVersions } from '../src/version-resolver.js';
import { findChangelogs } from '../src/changelog-finder.js';
import { summarizeChangelogs, getSemverType, getTokenUsage } from '../src/llm-summarizer.js';
import { formatReport } from '../src/output-formatter.js';
import { loadConfig, getApiKey, getGitHubToken, getModel, DEFAULT_MODEL, estimateCost } from '../src/config.js';
import { openExtractionCache } from '../src/llm-cache.js';
import { parseDependencyArg } from '../src/dependency-arg.js';
import { createProgressReporter } from '../src/progress.js';
import { createFileDebugLogger } from '../src/debug-logger.js';
import { resolve } from 'path';

/**
 * Prompts the user for confirmation
 */
function promptUser(question: string): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === 'y' || normalized === 'yes');
    });
  });
}

function parseMaxLookback(value: string): number {
  const parsed = parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 1) {
    throw new InvalidArgumentError('Must be a positive integer.');
  }
  return parsed;
}

const program = new Command();

program
  .name('dependency-news')
  .description('Discover and summarize dependency updates from package.json')
  .version('0.3.0')
  .argument('[dependencies...]', 'Dependencies to check. Use name@version (e.g., "wrangler@4.42") to specify a base version, or just the name to use the version from package.json')
  .option('-p, --package-json <path>', 'Path to package.json', 'package.json')
  .option('--no-color', 'Disable colored output')
  .option('-m, --model <model>', `OpenAI model to use (default: ${DEFAULT_MODEL})`)
  .option('-a, --all', 'Show complete changelogs instead of summaries (skips LLM summarization)')
  .option(
    '--max-lookback <n>',
    'Caps the changelog data sent to the LLM per dependency, controlling cost for dependencies that are many versions behind. ' +
      'Measured in chunks of ~8,000 characters; the newest changelog entries are kept and older ones beyond the cap are skipped ' +
      'unless previous runs already cached them (cached releases are included at no LLM cost). ' +
      'Raise it for more complete coverage of large upgrades, lower it to spend less.',
    parseMaxLookback,
    8
  )
  .option(
    '--debug',
    'Write debug logs to dependency-news-debug.log in the current working directory.'
  )
  .action(async (requestedDeps: string[], options: { packageJson?: string; color?: boolean; model?: string; all?: boolean; maxLookback?: number; debug?: string | boolean }) => {
    try {
      const debugLogger = options.debug ? createFileDebugLogger(resolve('dependency-news-debug.log')) : undefined;
      if (debugLogger) console.log(chalk.gray('🐛 Debug logging enabled'));

      console.log(chalk.yellow.bold('\n⚠️  WARNING'));
      console.log(chalk.yellow('   This tool is experimental and should not be relied upon to correctly surface important updates.\n'));

      const config = loadConfig();
      const githubToken = getGitHubToken(config) || null;
      if (!githubToken) {
        console.warn(chalk.yellow.bold('\n⚠️  WARNING: No GitHub token found!'));
        console.warn(chalk.yellow('   Without a GitHub token, you are limited to 60 API requests per hour.'));
        console.warn(chalk.yellow('   This will likely cause rate limiting errors when fetching changelogs.'));
        console.warn(chalk.yellow('   Set DEP_NEWS_GITHUB_TOKEN in your environment or add it to your config file.'));
        console.warn(chalk.yellow('   To create a token, go to:'));
        console.warn(chalk.yellow('   🔗 https://github.com/settings/personal-access-tokens'));

        const shouldContinue = await promptUser(chalk.cyan('Continue without a GitHub token? (y/n): '));
        if (!shouldContinue) {
          console.log(chalk.gray('Exiting. Set up a GitHub token and try again.'));
          process.exit(0);
        }
      }

      // Parse dependency arguments to extract any explicit versions
      const parsedArgs = requestedDeps.map(parseDependencyArg);
      const allHaveVersions = parsedArgs.length > 0 && parsedArgs.every(p => p.version !== undefined);

      let dependencies: { name: string; currentVersion: string }[];

      if (allHaveVersions) {
        // All dependencies have explicit versions - no need for package.json
        dependencies = parsedArgs.map(p => ({
          name: p.name,
          currentVersion: p.version!,
        }));
      } else {
        // Need to read package.json for at least some dependencies
        console.log('🔍 Discovering dependencies from package.json...');
        const { dependencies: allDependencies } = await discoverDependencies(options.packageJson);

        if (allDependencies.length === 0) {
          console.log('No dependencies found.');
          process.exit(0);
        }

        // Filter dependencies if specific ones were provided
        if (requestedDeps.length > 0) {
          const filtered: { name: string; currentVersion: string }[] = [];
          const notFound: string[] = [];

          for (const parsed of parsedArgs) {
            if (parsed.version) {
              // Explicit version provided - use it directly
              filtered.push({ name: parsed.name, currentVersion: parsed.version });
            } else {
              // Look up in package.json
              const found = allDependencies.find(dep => dep.name.toLowerCase() === parsed.name.toLowerCase());
              if (found) {
                filtered.push(found);
              } else {
                notFound.push(parsed.name);
              }
            }
          }

          if (filtered.length === 0) {
            console.error(chalk.red(`❌ Error: None of the specified dependencies were found in package.json.`));
            console.error(chalk.yellow(`   Requested: ${parsedArgs.map(p => p.name).join(', ')}`));
            console.error(chalk.yellow(`   Available dependencies: ${allDependencies.map(d => d.name).join(', ')}`));
            console.error(chalk.yellow(`   Tip: Use name@version syntax to check packages not in package.json`));
            process.exit(1);
          }

          if (notFound.length > 0) {
            console.warn(chalk.yellow(`⚠️  Warning: The following dependencies were not found in package.json: ${notFound.join(', ')}`));
            console.warn(chalk.yellow(`   Tip: Use name@version syntax to check packages not in package.json`));
          }

          dependencies = filtered;
        } else {
          dependencies = allDependencies;
        }
      }

      console.log(`Found ${dependencies.length} dependencies.`);
      console.log('📡 Resolving latest versions...');
      const packagesWithVersions = await resolveLatestVersions(dependencies);

      const apiKey = getApiKey(config);
      const model = getModel(config, options.model);

      // Check for API key and prompt if missing (unless --all is explicitly set)
      if (!apiKey && !options.all) {
        console.warn(chalk.yellow.bold('\n⚠️  WARNING: No OpenAI API key found!'));
        console.warn(chalk.yellow('   Without an OpenAI API key, LLM summarization cannot be performed.'));
        console.warn(chalk.yellow('   Set DEP_NEWS_OPENAI_KEY environment or add it to your config file'));
        console.warn(chalk.yellow('   to enable summarization. See README.md for configuration details.'));
        console.warn(chalk.yellow('\n   You can continue without summarization (will show full changelogs),'));
        console.warn(chalk.yellow('   or exit and configure an API key for better results.\n'));
        
        const shouldContinue = await promptUser(chalk.cyan('Continue without summarization? (y/n): '));
        if (!shouldContinue) {
          console.log(chalk.gray('Exiting. Set up an API key and try again.'));
          process.exit(0);
        }
        console.log(chalk.cyan('📄 Showing complete changelogs (no API key)...\n'));
      } else if (options.all) {
        console.log(chalk.cyan('📄 Showing complete changelogs (--all)...\n'));
      }

      const changelogProgress = createProgressReporter('📝 Finding changelogs', packagesWithVersions.length);
      const packagesWithChangelogs = await findChangelogs(
        packagesWithVersions,
        githubToken,
        name => changelogProgress.complete(name)
      );
      changelogProgress.stop();

      if (apiKey && !options.all) {
        // Extraction results are cached per release under the model's name
        // (~/.dependency-news/cache — see src/llm-cache.ts for the layout and
        // how to hack it), so runs with overlapping version ranges only pay
        // for releases they haven't seen.
        const cache = openExtractionCache({ model, debug: debugLogger });
        const summaryProgress = createProgressReporter(`🤖 Summarizing changes (with ${model})`, packagesWithChangelogs.length);
        const packagesWithSummaries = await summarizeChangelogs(packagesWithChangelogs, apiKey, model, {
          maxLookback: options.maxLookback,
          onProgress: name => summaryProgress.complete(name),
          debug: debugLogger,
          cache,
        });
        summaryProgress.stop();

        console.log(formatReport(packagesWithSummaries, false));

        const cacheStats = cache.stats();
        if (cacheStats.hits > 0) {
          console.log(chalk.gray(`\n♻️  ${cacheStats.hits} release note section(s) served from cache`));
        }

        // Display token usage from global tracker
        const tokenUsage = getTokenUsage();
        if (tokenUsage.totalTokens > 0) {
          console.log(chalk.gray('\n📊 Token Usage:'));
          console.log(chalk.gray(`   ${chalk.bold(tokenUsage.totalTokens.toLocaleString())} (${tokenUsage.promptTokens.toLocaleString()} in, ${tokenUsage.completionTokens.toLocaleString()} out)`));

          const cost = estimateCost(model, tokenUsage.promptTokens, tokenUsage.completionTokens);
          if (cost !== null) {
            console.log(chalk.gray(`   Estimated cost: ${chalk.bold(`$${cost.toFixed(4)}`)} (${model})\n`));
          } else {
            console.log('');
          }
        }
      } else {
        // Output without summaries (show full changelogs)
        const packagesWithoutSummaries = packagesWithChangelogs.map(pkg => ({
          ...pkg,
          summary: null,
          semverType: getSemverType(pkg.currentVersion, pkg.latestVersion || pkg.currentVersion),
        }));
        console.log(formatReport(packagesWithoutSummaries, true));
      }

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('❌ Error:', errorMessage);
      process.exit(1);
    }
  });

program.parse();
