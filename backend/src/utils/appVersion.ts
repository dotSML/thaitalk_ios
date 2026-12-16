export interface ReleaseInfo {
  version: string;
  buildId: string;
  builtAt?: string;
}

const TIMESTAMP_BUILD_ID_RE = /^\d{8}\.\d{4,6}$/;
const PLACEHOLDER_BUILD_IDS = new Set(['dev', 'prod', 'unknown']);

/**
 * Compares two semantic version strings (e.g. "1.4.0" vs "1.5.0").
 * Treats prerelease tags (e.g. "1.5.0-beta.1") as strictly lower than the
 * matching release ("1.5.0"). Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const splitVersion = (v: string) => {
    const clean = (v || '').trim().replace(/^v/i, '');
    const dashIdx = clean.indexOf('-');
    const core = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const prerelease = dashIdx >= 0 ? clean.slice(dashIdx + 1).trim() : '';
    const parts = core.split('.').map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
    return { parts, prerelease };
  };

  const parsedA = splitVersion(a);
  const parsedB = splitVersion(b);
  const len = Math.max(parsedA.parts.length, parsedB.parts.length, 3);

  for (let i = 0; i < len; i++) {
    const numA = parsedA.parts[i] ?? 0;
    const numB = parsedB.parts[i] ?? 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }

  if (parsedA.prerelease && !parsedB.prerelease) return -1;
  if (!parsedA.prerelease && parsedB.prerelease) return 1;
  if (parsedA.prerelease && parsedB.prerelease) {
    if (parsedA.prerelease > parsedB.prerelease) return 1;
    if (parsedA.prerelease < parsedB.prerelease) return -1;
  }
  return 0;
}

/**
 * Determines whether a remote release fetched from /api/version is newer
 * than the currently running client bundle.
 */
export function isUpdateAvailable(
  current: ReleaseInfo,
  remote: ReleaseInfo | null | undefined
): boolean {
  if (!remote || typeof remote.version !== 'string' || !remote.version.trim()) {
    return false;
  }

  const semverDiff = compareSemver(remote.version, current.version);
  if (semverDiff > 0) {
    return true;
  }
  if (semverDiff < 0) {
    return false;
  }

  // Same semver: compare production build IDs monotonically so republishing a newer
  // revision prompts users to update, while placeholder fallback IDs ('prod'/'dev') or
  // older rolling-deploy replicas never trigger infinite or backwards update prompts.
  const curBuild = (current.buildId || '').trim();
  const remBuild = (remote.buildId || '').trim();
  if (
    !curBuild ||
    !remBuild ||
    PLACEHOLDER_BUILD_IDS.has(curBuild.toLowerCase()) ||
    PLACEHOLDER_BUILD_IDS.has(remBuild.toLowerCase())
  ) {
    return false;
  }

  if (TIMESTAMP_BUILD_ID_RE.test(curBuild) && TIMESTAMP_BUILD_ID_RE.test(remBuild)) {
    return remBuild > curBuild;
  }

  return curBuild !== remBuild;
}

/**
 * Formats a clean user-facing version label like "v1.4.0".
 */
export function formatVersionLabel(version: string): string {
  const clean = version.trim().replace(/^v/i, '');
  return clean ? `v${clean}` : 'v1.0.0';
}

/**
 * Formats a compact build identifier for Settings display.
 */
export function formatBuildLabel(buildId?: string): string {
  const clean = (buildId || '').trim();
  if (!clean || clean === 'dev') {
    return 'Development build';
  }
  return `Build ${clean}`;
}
