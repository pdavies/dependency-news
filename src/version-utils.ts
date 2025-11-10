import { minVersion, valid, parse, compare } from 'semver';

/**
 * Extracts the minimum version from a version range
 * Handles ranges like "^1.0.0", "~1.2.3", ">=1.0.0", etc.
 */
export function extractMinVersion(versionRange: string): string {
  // If it's already a valid version (not a range), return it
  if (valid(versionRange)) {
    return versionRange;
  }

  // Try to get the minimum version from the range
  try {
    const min = minVersion(versionRange);
    return min ? min.version : versionRange;
  } catch {
    // If parsing fails, try to extract a version number
    const match = versionRange.match(/(\d+\.\d+\.\d+)/);
    return match ? match[1] : versionRange;
  }
}

/**
 * Compares two versions, handling ranges
 */
export function compareVersions(currentVersion: string, latestVersion: string): number | null {
  try {
    const currentMin = extractMinVersion(currentVersion);
    const currentParsed = parse(currentMin);
    const latestParsed = parse(latestVersion);

    if (!currentParsed || !latestParsed) {
      return null;
    }

    return compare(currentParsed, latestParsed);
  } catch {
    return null;
  }
}

