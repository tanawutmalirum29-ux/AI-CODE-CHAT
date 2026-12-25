import packageInfo from '../../package.json' with { type: 'json' };
const rawBuildId = process.env.APP_BUILD_ID
  || process.env.GITHUB_SHA
  || process.env.CODEBUILD_RESOLVED_SOURCE_VERSION
  || process.env.SOURCE_VERSION
  || process.env.COMMIT_SHA
  || '';
const buildId = String(rawBuildId).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 12) || null;
const startedAt = new Date().toISOString();

export function getAppVersionInfo() {
  return {
    name: String(packageInfo.name || 'ai-code-chat'),
    version: String(packageInfo.version || 'unknown'),
    buildId,
    startedAt
  };
}
