#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { discoverDependencies } from '../src/dependency-discovery.js';
import { resolveLatestVersions } from '../src/version-resolver.js';
import { findChangelogs } from '../src/changelog-finder.js';
import { summarizeChangelogs, getSemverType, getTokenUsage } from '../src/llm-summarizer.js';
import { formatReport } from '../src/output-formatter.js';
import { loadConfig, getApiKey, getGitHubToken, getModel, DEFAULT_MODEL } from '../src/config.js';

const program = new Command();

program
  .name('dependency-news')
  .description('Discover and summarize dependency updates from package.json')
  .version('0.1.0')
  .option('-p, --package-json <path>', 'Path to package.json', 'package.json')
  .option('--no-color', 'Disable colored output')
  .option('-m, --model <model>', `OpenAI model to use (default: ${DEFAULT_MODEL})`)
  .option('-a, --all', 'Show complete changelogs instead of summaries (skips LLM summarization)')
  .action(async (options: { packageJson?: string; color?: boolean; model?: string; all?: boolean }) => {
    try {
      // Experimental warning preamble
      console.log(chalk.yellow.bold('\n⚠️  WARNING'));
      console.log(chalk.yellow('   This tool is experimental and should not be relied upon to show important updates correctly. It especially should not be relied upon to monitor for security updates.\n'));

      const config = loadConfig();
      const githubToken = getGitHubToken(config) || null;
      if (!githubToken) {
        console.warn(chalk.yellow.bold('\n⚠️  WARNING: No GitHub token found!'));
        console.warn(chalk.yellow('   Without a GitHub token, you are limited to 60 API requests per hour.'));
        console.warn(chalk.yellow('   This will likely cause rate limiting errors when fetching changelogs.'));
        console.warn(chalk.yellow('   Set DEP_NEWS_GITHUB_TOKEN environment variable or add it to your config file.'));
        console.warn(chalk.yellow('   To create a token, go to:'));
        console.warn(chalk.yellow('   🔗 https://github.com/settings/personal-access-tokens'));
      }

      console.log('🔍 Discovering dependencies...');
      const { dependencies } = await discoverDependencies(options.packageJson);

      if (dependencies.length === 0) {
        console.log('No dependencies found.');
        process.exit(0);
      }

      console.log(`Found ${dependencies.length} dependencies.`);
      console.log('📡 Resolving latest versions...');
      const packagesWithVersions = await resolveLatestVersions(dependencies);

      const apiKey = getApiKey(config);
      const model = getModel(config, options.model);

      console.log('📝 Finding changelogs...');
      const packagesWithChangelogs = await findChangelogs(packagesWithVersions, githubToken);

      const showAll = options.all || !apiKey;
      
      if (showAll && !apiKey) {
        console.warn(chalk.yellow.bold('\n⚠️  No OpenAI API key found.'));
        console.warn(chalk.yellow('   Falling back to full changelog mode (--all).'));
        console.warn(chalk.yellow('   Set DEP_NEWS_OPENAI_KEY environment variable or create a config file'));
        console.warn(chalk.yellow('   to enable LLM summarization. See README.md for configuration details.\n'));
      } else if (options.all) {
        console.log(chalk.cyan('📄 Showing complete changelogs (--all flag set, skipping LLM summarization)...\n'));
      }

      if (apiKey && !options.all) {
        console.log(`🤖 Summarizing changes (with ${model})...`);
        const packagesWithSummaries = await summarizeChangelogs(packagesWithChangelogs, apiKey, model);
        
        console.log(formatReport(packagesWithSummaries, false));
        
        // Display token usage from global tracker
        const tokenUsage = getTokenUsage();
        if (tokenUsage.totalTokens > 0) {
          console.log(chalk.gray('\n📊 Token Usage:'));
          console.log(chalk.gray(`   Prompt tokens: ${tokenUsage.promptTokens.toLocaleString()}`));
          console.log(chalk.gray(`   Completion tokens: ${tokenUsage.completionTokens.toLocaleString()}`));
          console.log(chalk.gray(`   Total tokens: ${chalk.bold(tokenUsage.totalTokens.toLocaleString())}\n`));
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
