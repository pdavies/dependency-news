import fetch from 'node-fetch';
import type { Dependency, PackageWithVersion, NpmPackageInfo } from './types.js';

const NPM_REGISTRY = 'https://registry.npmjs.org';

interface VersionInfo {
  latestVersion: string;
  repository?: { type?: string; url?: string };
  homepage?: string;
}

/**
 * Resolves the latest version of a package from npm registry
 * Respects 'latest' vs 'next' tags
 */
export async function resolveLatestVersion(packageName: string, useNext = false): Promise<VersionInfo> {
  try {
    const response = await fetch(`${NPM_REGISTRY}/${packageName}`);
    
    if (!response.ok) {
      throw new Error(`Failed to fetch package info: ${response.statusText}`);
    }

    const data = await response.json() as NpmPackageInfo;
    
    // Get dist-tags to determine latest vs next
    const distTags = data['dist-tags'] || {};
    const latestVersion = useNext 
      ? (distTags.next || distTags.latest)
      : distTags.latest;

    if (!latestVersion) {
      throw new Error(`No latest version found for ${packageName}`);
    }

    return {
      latestVersion,
      repository: data.repository,
      homepage: data.homepage,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to resolve version for ${packageName}: ${message}`);
  }
}

/**
 * Resolves latest versions for multiple packages
 */
export async function resolveLatestVersions(dependencies: Dependency[]): Promise<PackageWithVersion[]> {
  const results = await Promise.allSettled(
    dependencies.map(async (dep) => {
      const info = await resolveLatestVersion(dep.name);
      return {
        ...dep,
        ...info,
      };
    })
  );

  return results.map((result, index) => {
    if (result.status === 'fulfilled') {
      return result.value;
    } else {
      return {
        ...dependencies[index],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      };
    }
  });
}

