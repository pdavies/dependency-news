import { valid, coerce } from 'semver';

export interface ParsedDependencyArg {
  name: string;
  version?: string;
}

/**
 * Parses a dependency argument that may include a version, normalizing
 * incomplete versions (e.g. "4", "4.42") to full semver ("4.0.0", "4.42.0").
 *
 * Examples:
 *   "wrangler"            -> { name: "wrangler" }
 *   "wrangler@4.42"       -> { name: "wrangler", version: "4.42.0" }
 *   "@scope/pkg@1.2.3"    -> { name: "@scope/pkg", version: "1.2.3" }
 */
export function parseDependencyArg(arg: string): ParsedDependencyArg {
  let name: string;
  let rawVersion: string | undefined;

  if (arg.startsWith('@')) {
    const slashIndex = arg.indexOf('/');
    if (slashIndex === -1) {
      return { name: arg };
    }
    const afterSlash = arg.slice(slashIndex + 1);
    const atIndex = afterSlash.indexOf('@');
    if (atIndex === -1) {
      return { name: arg };
    }
    name = arg.slice(0, slashIndex + 1 + atIndex);
    rawVersion = afterSlash.slice(atIndex + 1);
  } else {
    const atIndex = arg.indexOf('@');
    if (atIndex === -1) {
      return { name: arg };
    }
    name = arg.slice(0, atIndex);
    rawVersion = arg.slice(atIndex + 1);
  }

  if (!rawVersion) {
    return { name };
  }

  return { name, version: normalizeVersion(rawVersion) };
}

/**
 * Normalizes a user-supplied version string to a full semver. Falls back to
 * the original string if it can't be coerced (so downstream parsing can decide
 * what to do).
 */
function normalizeVersion(version: string): string {
  if (valid(version)) {
    return version;
  }
  const coerced = coerce(version);
  return coerced ? coerced.version : version;
}
