import '@tanstack/react-start/server-only'

import { z } from 'zod'
import {
  createGitHubAppJwt,
  GITHUB_API_URL,
  getGitHubInstallationToken,
  githubHeaders,
  githubInstallationSchema,
  githubRequest,
  readGitHubAppCredentials,
} from '@/lib/github-app-auth'
import {
  GITHUB_SECURITY_SOURCES,
  type GitHubAlertSeverity,
  type GitHubSecurityAlert,
  type GitHubSecuritySnapshot,
  type GitHubSecuritySource,
  type GitHubSecuritySourceResult,
} from '@/lib/github-security'

const PAGE_SIZE = 100
const MAX_PAGES = 10
const CAPTURE_TIMEOUT_MS = 60_000
const text = z.string().max(4_000)
const severity = z.enum(['critical', 'high', 'medium', 'low'])
const alertBase = z.object({
  number: z.number().int().positive(),
  state: z.literal('open'),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
})
const codeAlert = alertBase.extend({
  rule: z.object({
    id: text.nullish(),
    description: text.nullish(),
    security_severity_level: severity.nullish(),
  }),
  tool: z.object({ name: text }),
  most_recent_instance: z.object({
    location: z.object({
      path: text,
      start_line: z.number().int().positive().optional(),
    }),
  }),
})
const dependencyAlert = alertBase.extend({
  dependency: z.object({
    package: z.object({ name: text, ecosystem: text }),
    manifest_path: text,
  }),
  security_advisory: z.object({
    ghsa_id: text,
    summary: text,
    severity,
  }),
  security_vulnerability: z.object({
    first_patched_version: z.object({ identifier: text }).nullable(),
  }),
})
// Select provider metadata only. Never persist the secret value or locations.
const secretAlert = alertBase.extend({ secret_type_display_name: text })

interface CaptureOptions {
  readonly request?: typeof fetch
  readonly env?: Record<string, string | undefined>
  readonly signal?: AbortSignal
}

export async function captureGitHubSecurity(
  repositoryUrl: string,
  branch: string,
  options: CaptureOptions = {},
): Promise<GitHubSecuritySnapshot> {
  const repository = githubRepositoryName(repositoryUrl)
  const snapshot = {
    capturedAt: new Date().toISOString(),
    repository,
    branch,
  }
  if (!repository) return { ...snapshot, sources: [] }

  const request = options.request ?? fetch
  const env = options.env ?? process.env
  const signal = AbortSignal.any([
    AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ])
  let token: string | undefined
  try {
    const credentials = readGitHubAppCredentials(env)
    if (credentials) {
      const response = await githubRequest(
        request,
        `${GITHUB_API_URL}/repos/${repository}/installation`,
        {
          headers: githubHeaders(createGitHubAppJwt(credentials)),
          signal,
          redirect: 'error',
        },
      )
      if (!response.ok) {
        return {
          ...snapshot,
          sources: allSources(
            [401, 403, 404].includes(response.status)
              ? 'forbidden'
              : 'unavailable',
            `GitHub App installation lookup failed (HTTP ${response.status}). Install the configured App on this repository.`,
          ),
        }
      }
      const installation = githubInstallationSchema.parse(await response.json())
      token = await getGitHubInstallationToken(
        credentials,
        String(installation.id),
        {
          request,
          signal,
        },
      )
    } else {
      token = env.GITHUB_TOKEN?.trim()
    }
  } catch {
    return {
      ...snapshot,
      sources: allSources(
        'unavailable',
        'Could not authenticate with GitHub. Check the configured App credentials and GitHub availability.',
      ),
    }
  }
  if (!token) {
    return {
      ...snapshot,
      sources: allSources(
        'not-configured',
        'Configure a GitHub App or token with read access to security alerts.',
      ),
    }
  }

  const sources = await Promise.all(
    GITHUB_SECURITY_SOURCES.map((source) =>
      captureSource(source, repository, branch, token, request, signal),
    ),
  )
  return { ...snapshot, sources }
}

function githubRepositoryName(value: string): string | null {
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'github.com' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return null
    const match = /^\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(
      url.pathname.replace(/\.git\/?$/, ''),
    )
    if (
      !match ||
      match[1] === '.' ||
      match[1] === '..' ||
      match[2] === '.' ||
      match[2] === '..'
    )
      return null
    return `${match[1]}/${match[2]}`
  } catch {
    return null
  }
}

function allSources(
  status: GitHubSecuritySourceResult['status'],
  message: string,
): GitHubSecuritySourceResult[] {
  return GITHUB_SECURITY_SOURCES.map((source) => ({
    source,
    status,
    message,
    alerts: [],
  }))
}

async function captureSource(
  source: GitHubSecuritySource,
  repository: string,
  branch: string,
  token: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<GitHubSecuritySourceResult> {
  const alerts = new Map<number, GitHubSecurityAlert>()
  const result = (
    status: GitHubSecuritySourceResult['status'],
    message: string | null,
  ): GitHubSecuritySourceResult => ({
    source,
    status,
    message,
    alerts: [...alerts.values()].sort(compareAlerts),
  })
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const url = new URL(
        `${GITHUB_API_URL}/repos/${repository}/${source}/alerts`,
      )
      url.searchParams.set('state', 'open')
      url.searchParams.set('per_page', String(PAGE_SIZE))
      url.searchParams.set('page', String(page))
      if (source === 'code-scanning') {
        url.searchParams.set('ref', `refs/heads/${branch}`)
      }
      const response = await githubRequest(request, url, {
        headers: githubHeaders(token),
        signal,
        redirect: 'error',
      })
      if (!response.ok) {
        const failure = await sourceFailure(response)
        return result(
          alerts.size > 0 ? 'partial' : failure.status,
          failure.message,
        )
      }
      const rows = z
        .array(z.unknown())
        .max(PAGE_SIZE)
        .parse(await response.json())
      for (const row of rows) {
        const alert = normalizeAlert(source, repository, row)
        alerts.set(alert.number, alert)
      }
      if (!/rel="next"/.test(response.headers.get('link') ?? '')) {
        return result('complete', null)
      }
    }
    return result(
      'partial',
      `Capture stopped after ${MAX_PAGES} pages (up to ${MAX_PAGES * PAGE_SIZE} alerts). View the remaining alerts in GitHub.`,
    )
  } catch {
    return result(
      alerts.size > 0 ? 'partial' : 'unavailable',
      'GitHub alerts could not be fully retrieved. The request timed out, failed, or returned an invalid response. Try again on the next scan.',
    )
  }
}

async function sourceFailure(response: Response): Promise<{
  readonly status: GitHubSecuritySourceResult['status']
  readonly message: string
}> {
  if (
    response.status === 429 ||
    response.headers.get('x-ratelimit-remaining') === '0' ||
    response.headers.has('retry-after')
  ) {
    return {
      status: 'unavailable',
      message: 'GitHub rate limit reached. Try again on the next scan.',
    }
  }
  const body: unknown = await response.json().catch(() => null)
  const parsed = z.object({ message: z.string() }).safeParse(body)
  if (
    [403, 404].includes(response.status) &&
    parsed.success &&
    /\bdisabled\b|\bnot enabled\b|must be enabled/i.test(parsed.data.message)
  ) {
    return {
      status: 'disabled',
      message:
        'This alert source is disabled in GitHub. Enable it in the repository’s security settings.',
    }
  }
  if ([401, 403, 404].includes(response.status)) {
    return {
      status: 'forbidden',
      message: `GitHub did not allow access (HTTP ${response.status}). Check the App’s alert permissions, repository installation, and whether this source is enabled.`,
    }
  }
  return {
    status: 'unavailable',
    message: `GitHub alerts are unavailable (HTTP ${response.status}). Try again on the next scan.`,
  }
}

function normalizeAlert(
  source: GitHubSecuritySource,
  repository: string,
  input: unknown,
): GitHubSecurityAlert {
  const base = alertBase.parse(input)
  const common = {
    number: base.number,
    createdAt: base.created_at,
    updatedAt: base.updated_at,
    url: `https://github.com/${repository}/security/${source}/${base.number}`,
    path: null,
    line: null,
    ruleId: null,
    tool: null,
    package: null,
    ecosystem: null,
    patchedVersion: null,
    severity: 'unknown' as const,
  }
  switch (source) {
    case 'code-scanning': {
      const alert = codeAlert.parse(input)
      return {
        ...common,
        title: alert.rule.description ?? alert.rule.id ?? 'Code scanning alert',
        severity: alert.rule.security_severity_level ?? 'unknown',
        path: alert.most_recent_instance.location.path,
        line: alert.most_recent_instance.location.start_line ?? null,
        ruleId: alert.rule.id ?? null,
        tool: alert.tool.name,
      }
    }
    case 'dependabot': {
      const alert = dependencyAlert.parse(input)
      return {
        ...common,
        title: alert.security_advisory.summary,
        severity: alert.security_advisory.severity,
        path: alert.dependency.manifest_path,
        ruleId: alert.security_advisory.ghsa_id,
        package: alert.dependency.package.name,
        ecosystem: alert.dependency.package.ecosystem,
        patchedVersion:
          alert.security_vulnerability.first_patched_version?.identifier ??
          null,
      }
    }
    case 'secret-scanning': {
      const alert = secretAlert.parse(input)
      return { ...common, title: `${alert.secret_type_display_name} exposed` }
    }
  }
}

const SEVERITY_RANK: Record<GitHubAlertSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
}

function compareAlerts(
  left: GitHubSecurityAlert,
  right: GitHubSecurityAlert,
): number {
  return (
    SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
    left.number - right.number
  )
}
