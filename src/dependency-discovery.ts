import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import type { Dependency, DependencyDiscoveryResult } from './types.js';

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Discovers dependencies from package.json
 * Future: Can be extended to read from lockfiles
 */
export async function discoverDependencies(packageJsonPath = './package.json'): Promise<DependencyDiscoveryResult> {
  const fullPath = join(process.cwd(), packageJsonPath);
  
  if (!existsSync(fullPath)) {
    throw new Error(`package.json not found at ${fullPath}`);
  }

  const packageJson = JSON.parse(readFileSync(fullPath, 'utf-8')) as PackageJson;
  
  const dependencies = {
    ...packageJson.dependencies || {},
    ...packageJson.devDependencies || {},
  };

  const deps: Dependency[] = Object.entries(dependencies).map(([name, version]) => ({
    name,
    currentVersion: version,
    // Future: can add lockfileVersion here
  }));

  return {
    dependencies: deps,
    packageJsonPath: fullPath,
    // Future: can add workspace info here for monorepo support
  };
}

