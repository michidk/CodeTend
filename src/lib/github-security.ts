export const GITHUB_SECURITY_SOURCES = [
  'code-scanning',
  'dependabot',
  'secret-scanning',
] as const

export type GitHubSecuritySource = (typeof GITHUB_SECURITY_SOURCES)[number]

export const GITHUB_SECURITY_LABELS: Record<GitHubSecuritySource, string> = {
  'code-scanning': 'Code scanning',
  dependabot: 'Dependabot',
  'secret-scanning': 'Secret scanning',
}

export type GitHubAlertSeverity =
  | 'critical'
  | 'high'
  | 'medium'
  | 'low'
  | 'unknown'

export type GitHubSecurityStatus =
  | 'complete'
  | 'partial'
  | 'disabled'
  | 'forbidden'
  | 'unavailable'
  | 'not-configured'

export interface GitHubSecurityAlert {
  readonly number: number
  readonly title: string
  readonly severity: GitHubAlertSeverity
  readonly url: string
  readonly path: string | null
  readonly line: number | null
  readonly ruleId: string | null
  readonly tool: string | null
  readonly package: string | null
  readonly ecosystem: string | null
  readonly patchedVersion: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface GitHubSecuritySourceResult {
  readonly source: GitHubSecuritySource
  readonly status: GitHubSecurityStatus
  readonly message: string | null
  readonly alerts: readonly GitHubSecurityAlert[]
}

export interface GitHubSecuritySnapshot {
  readonly capturedAt: string
  readonly repository: string | null
  readonly branch: string
  readonly sources: readonly GitHubSecuritySourceResult[]
}

export function githubSecurityUrl(
  repository: string,
  source: GitHubSecuritySource,
): string {
  return `https://github.com/${repository}/security/${source}`
}
