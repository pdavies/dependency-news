import chalk from 'chalk';
import { compareVersions } from './version-utils.js';
import { sortChangeItems } from './structured-summary.js';
import type { ChangeCategory, ChangeItem, PackageWithSummary, SemverType, SummaryCoverage } from './types.js';

/**
 * Formats semver type with color
 */
function formatSemverType(type: SemverType): string {
  switch (type) {
    case 'major':
      return chalk.red.bold(type.toUpperCase());
    case 'minor':
      return chalk.yellow.bold(type.toUpperCase());
    case 'patch':
      return chalk.green.bold(type.toUpperCase());
    default:
      return chalk.gray(type);
  }
}

/**
 * Formats version range
 */
function formatVersionRange(currentVersion: string, latestVersion: string, semverType: SemverType): string {
  const versionText = `${currentVersion} → ${latestVersion}`;
  const typeText = formatSemverType(semverType);
  return `${chalk.cyan(versionText)} ${chalk.gray('(')}${typeText}${chalk.gray(')')}`;
}

/**
 * Formats a category tag with color (empty for "other")
 */
function formatCategoryTag(category: ChangeCategory): string {
  switch (category) {
    case 'breaking':
      return chalk.red.bold('[BREAKING]') + ' ';
    case 'security':
      return chalk.magenta.bold('[SECURITY]') + ' ';
    case 'deprecation':
      return chalk.yellow.bold('[DEPRECATION]') + ' ';
    case 'feature':
      return chalk.green('[FEATURE]') + ' ';
    case 'fix':
      return chalk.cyan('[FIX]') + ' ';
    case 'performance':
      return chalk.blue('[PERF]') + ' ';
    default:
      return '';
  }
}

/**
 * Formats warnings for incomplete summaries so missing data is never silent
 */
function formatCoverageNotices(coverage: SummaryCoverage | undefined): string[] {
  if (!coverage) return [];

  const notices: string[] = [];
  if (coverage.failedChunks > 0) {
    notices.push(
      chalk.yellow(
        `⚠ Partial summary: ${coverage.failedChunks} of ${coverage.totalChunks} parts of the changelog failed to summarize, so some changes may be missing`
      )
    );
  }
  if (coverage.clampedByLookback) {
    const boundary = coverage.oldestVersionConsidered
      ? `v${coverage.oldestVersionConsidered}`
      : 'an intermediate version';
    notices.push(
      chalk.yellow(
        `⚠ Only looked as far back as ${boundary} — older changes were skipped (raise --max-lookback to include them)`
      )
    );
  }
  if (coverage.truncatedVersions.length > 0) {
    const named = coverage.truncatedVersions.filter((v): v is string => v !== null);
    const what =
      named.length > 0 ? named.map(v => `v${v}`).join(', ') : 'part of the changelog';
    notices.push(
      chalk.yellow(
        `⚠ Release notes too large to read fully: ${what} — only the beginning of each was summarized`
      )
    );
  }
  return notices;
}

/**
 * Formats structured change items, most severe first
 */
function formatChangeItems(items: ChangeItem[]): string {
  if (items.length === 0) {
    return `  ${chalk.gray('No notable changes in this upgrade')}`;
  }

  return sortChangeItems(items)
    .map(item => {
      const tag = formatCategoryTag(item.category);
      const version = item.version ? chalk.gray(` (v${item.version})`) : '';
      return `  ${chalk.gray('•')} ${tag}${item.description}${version}`;
    })
    .join('\n');
}

/**
 * Formats summary bullets, highlighting tags
 */
function formatSummary(summary: string | null | undefined): string {
  if (!summary) return chalk.gray('No summary available');

  const lines = summary.split('\n');
  return lines.map(line => {
    let formatted = line.trim();
    
    // Highlight tags
    formatted = formatted.replace(/\[BREAKING\]/gi, chalk.red.bold('[BREAKING]'));
    formatted = formatted.replace(/\[DEPRECATION\]/gi, chalk.yellow.bold('[DEPRECATION]'));
    formatted = formatted.replace(/\[SECURITY\]/gi, chalk.magenta.bold('[SECURITY]'));
    
    // Format bullet points
    if (formatted.startsWith('-') || formatted.startsWith('•')) {
      return `  ${chalk.gray('•')} ${formatted.substring(1).trim()}`;
    }
    
    return `  ${formatted}`;
  }).join('\n');
}

/**
 * Formats full changelog text
 */
function formatFullChangelog(changelog: string | null | undefined): string {
  if (!changelog) {
    return chalk.gray('   No changelog available');
  }

  const lines = changelog.split('\n');
  return lines.map(line => {
    // Preserve formatting but add indentation
    if (line.trim() === '') {
      return '';
    }
    return `   ${line}`;
  }).join('\n');
}

/**
 * Formats a single package report
 */
function formatPackageReport(pkg: PackageWithSummary, showFullChangelog: boolean = false): string | null {
  const { name, currentVersion, latestVersion, semverType, summary, changes, changelog, changelogUrl, error } = pkg;

  if (!latestVersion) {
    return null;
  }

  // Skip if versions are the same
  const versionComparison = compareVersions(currentVersion, latestVersion);
  if (versionComparison === 0) {
    return null;
  }

  const output: string[] = [];

  // Package name and version
  output.push(chalk.bold.blue(`\n📦 ${name}`) + ` ${formatVersionRange(currentVersion, latestVersion, semverType || 'unknown')}`);

  // Summary, full changelog, or error
  if (error) {
    output.push(`   ${chalk.red('⚠')} ${chalk.red(error)}`);
  } else if (showFullChangelog) {
    if (changelog) {
      output.push(`\n${formatFullChangelog(changelog)}`);
    } else {
      output.push(`   ${chalk.gray('No changelog available')}`);
    }
  } else if (changes) {
    output.push(`\n${formatChangeItems(changes)}`);
  } else if (summary) {
    output.push(`\n${formatSummary(summary)}`);
  } else {
    output.push(`   ${chalk.gray('No summary available')}`);
  }

  const notices = formatCoverageNotices(pkg.coverage);
  if (!error && notices.length > 0) {
    output.push('\n' + notices.map(notice => `   ${notice}`).join('\n'));
  }

  // Changelog link
  if (changelogUrl) {
    output.push(`\n   ${chalk.gray('🔗')} ${chalk.underline.gray(changelogUrl)}`);
  }

  return output.join('\n');
}

/**
 * Gets sort order for semver types (major first, then minor, then patch)
 */
function getSemverSortOrder(type: SemverType | undefined): number {
  switch (type) {
    case 'major':
      return 0;
    case 'minor':
      return 1;
    case 'patch':
      return 2;
    default:
      return 3; // unknown types go last
  }
}

/**
 * Formats a package without changelog in compact format
 */
function formatPackageWithoutChangelog(pkg: PackageWithSummary): string | null {
  const { name, currentVersion, latestVersion, semverType, changelogUrl } = pkg;
  
  if (!latestVersion) {
    return null;
  }

  // Skip if versions are the same
  const versionComparison = compareVersions(currentVersion, latestVersion);
  if (versionComparison === 0) {
    return null;
  }

  const versionRange = formatVersionRange(currentVersion, latestVersion, semverType || 'unknown');
  const url = changelogUrl ? ` ${changelogUrl}` : '';
  return `📦 ${chalk.bold.blue(name)} ${versionRange}${url}`;
}

/**
 * Formats the complete report
 */
export function formatReport(packages: PackageWithSummary[], showFullChangelog: boolean = false): string {
  const output: string[] = [];
  
  // Filter out packages with no updates
  const packagesWithUpdates = packages.filter(pkg => {
    if (!pkg.latestVersion) return false;
    const comparison = compareVersions(pkg.currentVersion, pkg.latestVersion);
    // Only show packages with different versions (or comparison failures)
    // Don't show packages that are up-to-date, even if they have errors
    return comparison !== 0 && comparison !== null;
  });

  if (packagesWithUpdates.length === 0) {
    return chalk.green('\n✨ All dependencies are up to date!\n');
  }

  // Separate packages with and without changelogs
  const packagesWithChangelogs: PackageWithSummary[] = [];
  const packagesWithoutChangelogs: PackageWithSummary[] = [];

  packagesWithUpdates.forEach(pkg => {
    if (pkg.error === 'No changelog available') {
      packagesWithoutChangelogs.push(pkg);
    } else {
      packagesWithChangelogs.push(pkg);
    }
  });

  // Sort packages with changelogs by semver type (major, minor, patch)
  packagesWithChangelogs.sort((a, b) => {
    const orderA = getSemverSortOrder(a.semverType);
    const orderB = getSemverSortOrder(b.semverType);
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    // If same semver type, sort alphabetically by name
    return a.name.localeCompare(b.name);
  });

  output.push(chalk.bold.white('\n📋 Dependency Update Summary\n'));
  output.push(chalk.gray('─'.repeat(60)));

  // Format packages with changelogs
  packagesWithChangelogs.forEach(pkg => {
    const report = formatPackageReport(pkg, showFullChangelog);
    if (report) {
      output.push(report);
    }
  });

  // Format packages without changelogs in compact format
  if (packagesWithoutChangelogs.length > 0) {
    // Sort packages without changelogs by semver type as well
    packagesWithoutChangelogs.sort((a, b) => {
      const orderA = getSemverSortOrder(a.semverType);
      const orderB = getSemverSortOrder(b.semverType);
      if (orderA !== orderB) {
        return orderA - orderB;
      }
      // If same semver type, sort alphabetically by name
      return a.name.localeCompare(b.name);
    });

    output.push(chalk.gray('\n' + '─'.repeat(60)));
    output.push(`\n${chalk.yellow('⚠')} ${chalk.bold('No changelog found for:')}\n`);
    packagesWithoutChangelogs.forEach(pkg => {
      const formatted = formatPackageWithoutChangelog(pkg);
      if (formatted) {
        output.push(formatted);
      }
    });
  }

  output.push(chalk.gray('\n' + '─'.repeat(60)));
  
  const updateCount = packagesWithUpdates.filter(pkg => {
    if (!pkg.latestVersion) return false;
    const comparison = compareVersions(pkg.currentVersion, pkg.latestVersion);
    return comparison !== 0 && comparison !== null;
  }).length;

  output.push(chalk.gray(`\nFound ${updateCount} package${updateCount !== 1 ? 's' : ''} with updates.\n`));

  return output.join('\n');
}
