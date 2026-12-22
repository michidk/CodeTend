import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { GitHubSecurityFindings } from '@/components/health/github-security-findings'
import type { GitHubSecuritySnapshot } from '@/lib/github-security'

const snapshot: GitHubSecuritySnapshot = {
  repository: 'example/project',
  branch: 'release',
  capturedAt: '2026-12-22T12:00:00Z',
  sources: [
    {
      source: 'code-scanning',
      status: 'forbidden',
      message: 'Grant read access to code scanning alerts.',
      alerts: [],
    },
    { source: 'dependabot', status: 'complete', message: null, alerts: [] },
    {
      source: 'secret-scanning',
      status: 'disabled',
      message: 'Enable secret scanning in GitHub.',
      alerts: [],
    },
  ],
}

describe('GitHub security findings display', () => {
  test('shows source failures separately from a successful empty capture', () => {
    const markup = renderToStaticMarkup(
      <GitHubSecurityFindings snapshot={snapshot} />,
    )
    expect(markup).toContain('Access required')
    expect(markup).toContain('Disabled in GitHub')
    expect(markup).toContain('Grant read access')
    expect(markup).toContain('Alert totals are unknown')
    expect(markup.match(/No open alerts returned by GitHub/g)).toHaveLength(1)
    expect(markup).toContain('<code>release</code>')
    expect(markup).toContain(
      'https://github.com/example/project/security/dependabot',
    )
  })

  test('shows an uncaptured scan without claiming it has no alerts', () => {
    const markup = renderToStaticMarkup(
      <GitHubSecurityFindings snapshot={null} />,
    )
    expect(markup).toContain('Run a scan to capture')
    expect(markup).not.toContain('No open alerts')
    expect(markup).not.toContain('0 open')
  })

  test('labels partial capture counts, escapes titles, and bounds the initial list', () => {
    const markup = renderToStaticMarkup(
      <GitHubSecurityFindings
        snapshot={{
          ...snapshot,
          sources: [
            {
              source: 'secret-scanning',
              status: 'partial',
              message: 'Capture limit reached.',
              alerts: Array.from({ length: 21 }, (_, index) => ({
                number: index + 1,
                title: '<script>untrusted title</script>',
                severity: 'unknown',
                url: `https://github.com/example/project/security/secret-scanning/${index + 1}`,
                path: null,
                line: null,
                ruleId: null,
                tool: null,
                package: null,
                ecosystem: null,
                patchedVersion: null,
                createdAt: snapshot.capturedAt,
                updatedAt: snapshot.capturedAt,
              })),
            },
          ],
        }}
      />,
    )
    expect(markup).toContain('At least 21 open')
    expect(markup).toContain('Incomplete capture')
    expect(markup).toContain('Severity unassigned')
    expect(markup).toContain('Secret values and locations are omitted')
    expect(markup).toContain('&lt;script&gt;untrusted title&lt;/script&gt;')
    expect(markup).not.toContain('<script>')
    expect(markup.match(/<li /g)).toHaveLength(20)
    expect(markup).toContain('Show more alerts (1 remaining)')
  })
})
