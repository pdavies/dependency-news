import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { Config } from './types.js';

const CONFIG_FILE_NAME = '.dependency-news.json';
const CONFIG_PATHS = [
  join(process.cwd(), CONFIG_FILE_NAME),
  join(homedir(), CONFIG_FILE_NAME),
];

/**
 * Default OpenAI model to use
 */
export const DEFAULT_MODEL = 'gpt-5.4-mini';

/**
 * Per-model pricing in USD per 1M tokens, used for best-effort cost estimates.
 * Only models listed here get a cost estimate in the run summary.
 */
export const MODEL_PRICING: Record<string, { inputPerMillion: number; outputPerMillion: number }> = {
  'gpt-5.4-mini': { inputPerMillion: 0.75, outputPerMillion: 4.5 },
};

/**
 * Best-effort cost estimate (USD) for a run, or null if the model's pricing is unknown.
 */
export function estimateCost(
  model: string,
  promptTokens: number,
  completionTokens: number
): number | null {
  const pricing = MODEL_PRICING[model];
  if (!pricing) return null;
  return (
    (promptTokens / 1_000_000) * pricing.inputPerMillion +
    (completionTokens / 1_000_000) * pricing.outputPerMillion
  );
}

export function loadConfig(): Config {
  for (const configPath of CONFIG_PATHS) {
    if (existsSync(configPath)) {
      try {
        const config = JSON.parse(readFileSync(configPath, 'utf-8')) as Config;
        return config;
      } catch (error) {
        console.warn(`Warning: Could not parse config file at ${configPath}`);
      }
    }
  }
  
  return {};
}

export function getApiKey(config: Config): string | undefined {
  return process.env.DEP_NEWS_OPENAI_KEY || config.openai?.apiKey;
}

export function getGitHubToken(config: Config): string | undefined {
  return process.env.DEP_NEWS_GITHUB_TOKEN || config.github?.token;
}

export function getModel(config: Config, commandLineModel?: string): string {
  return commandLineModel || config.openai?.model || DEFAULT_MODEL;
}
