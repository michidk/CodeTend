import { Link } from '@tanstack/react-router'
import { ExternalLink } from 'lucide-react'
import { useState } from 'react'
import { SectionHeading } from '@/components/page-layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { formatDateTime } from '@/lib/format'
import {
  GITHUB_SECURITY_LABELS,
  type GitHubSecurityAlert,
  type GitHubSecuritySnapshot,
  type GitHubSecuritySourceResult,
  type GitHubSecurityStatus,
  githubSecurityUrl,
} from '@/lib/github-security'

const STATUS_LABELS: Record<GitHubSecurityStatus, string> = {
  complete: 'Captured',
  partial: 'Incomplete capture',
  disabled: 'Disabled in GitHub',
  forbidden: 'Access required',
  unavailable: 'Unavailable',
  'not-configured': 'Setup required',
}
const PAGE_SIZE = 20

export function GitHubSecurityFindings({
  snapshot,
  scanId,
}: {
  readonly snapshot: GitHubSecuritySnapshot | null
  readonly scanId?: number
}) {
  const repository = snapshot?.repository
  return (
    <section
      aria-labelledby="github-security-heading"
      className="space-y-3 sm:space-y-4"
    >
      <SectionHeading id="github-security-heading" color="bg-candy-sky">
        GitHub security findings
      </SectionHeading>
      <p className="max-w-prose text-sm text-muted-foreground">
        Open alerts imported from GitHub during each scan. Manage their status
        in GitHub. These alerts are shown separately from CodeTend’s scored
        findings.
      </p>
      {!snapshot ? (
        <Card>
          <CardContent className="text-sm text-muted-foreground">
            Run a scan to capture GitHub code scanning, Dependabot, and secret
            scanning alerts.
          </CardContent>
        </Card>
      ) : !repository ? (
        <Card>
          <CardContent className="text-sm text-muted-foreground">
            GitHub alert imports are available for repositories hosted at
            https://github.com.
          </CardContent>
        </Card>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            Captured {formatDateTime(snapshot.capturedAt)}
            {scanId ? (
              <>
                {' '}
                in{' '}
                <Link
                  to="/scans/$scanId"
                  params={{ scanId: String(scanId) }}
                  className="text-link hover:underline"
                >
                  scan #{scanId}
                </Link>
              </>
            ) : null}
            . Code scanning covers branch <code>{snapshot.branch}</code>.
            Dependabot and secret scanning cover the repository.
          </p>
          <div className="space-y-3">
            {snapshot.sources.map((result) => (
              <GitHubSourceFindings
                key={`${snapshot.capturedAt}:${result.source}`}
                result={result}
                repository={repository}
              />
            ))}
          </div>
        </>
      )}
    </section>
  )
}

function GitHubSourceFindings({
  result,
  repository,
}: {
  readonly result: GitHubSecuritySourceResult
  readonly repository: string
}) {
  const [visible, setVisible] = useState(PAGE_SIZE)
  const complete = result.status === 'complete'
  return (
    <Card>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-display font-bold">
              {GITHUB_SECURITY_LABELS[result.source]}
            </h3>
            <Badge
              variant="outline"
              className={complete ? 'text-positive-text' : 'text-warning-text'}
            >
              {STATUS_LABELS[result.status]}
            </Badge>
            {complete || result.alerts.length > 0 ? (
              <span className="text-sm text-muted-foreground">
                {complete ? '' : 'At least '}
                {result.alerts.length} open
              </span>
            ) : null}
          </div>
          <a
            href={githubSecurityUrl(repository, result.source)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-sm text-link hover:underline"
          >
            View in GitHub{' '}
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </div>
        {result.message ? (
          <p className="max-w-prose text-sm text-warning-text">
            {result.message} Alert totals are unknown until a complete capture
            succeeds.
          </p>
        ) : null}
        {complete && result.alerts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No open alerts returned by GitHub.
          </p>
        ) : null}
        {result.source === 'secret-scanning' && result.alerts.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            Secret values and locations are omitted. GitHub does not assign
            severity to these alerts.
          </p>
        ) : null}
        {result.alerts.length > 0 ? (
          <ul className="divide-y divide-border">
            {result.alerts.slice(0, visible).map((alert) => (
              <GitHubAlertRow key={alert.number} alert={alert} />
            ))}
          </ul>
        ) : null}
        {result.alerts.length > visible ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setVisible((count) => count + PAGE_SIZE)}
          >
            Show more alerts ({result.alerts.length - visible} remaining)
          </Button>
        ) : null}
      </CardContent>
    </Card>
  )
}

function GitHubAlertRow({ alert }: { readonly alert: GitHubSecurityAlert }) {
  return (
    <li className="space-y-1 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start gap-2">
        <Badge
          variant="outline"
          className={
            alert.severity === 'critical' || alert.severity === 'high'
              ? 'text-destructive-text'
              : 'text-muted-foreground'
          }
        >
          {alert.severity === 'unknown'
            ? 'Severity unassigned'
            : alert.severity}
        </Badge>
        <a
          href={alert.url}
          target="_blank"
          rel="noreferrer"
          className="min-w-0 flex-1 break-words text-sm font-semibold text-link hover:underline"
        >
          {alert.title}
        </a>
        <span className="text-xs text-muted-foreground">#{alert.number}</span>
      </div>
      {alert.path ? (
        <p className="break-all text-xs text-muted-foreground">
          {alert.path}
          {alert.line ? `:${alert.line}` : ''}
        </p>
      ) : null}
      {alert.package ? (
        <p className="break-words text-xs text-muted-foreground">
          {alert.ecosystem}: {alert.package}
          {alert.patchedVersion
            ? ` · patched in ${alert.patchedVersion}`
            : ' · no patched version reported'}
        </p>
      ) : null}
      {alert.ruleId || alert.tool ? (
        <p className="break-words text-xs text-muted-foreground">
          {[alert.tool, alert.ruleId].filter(Boolean).join(' · ')}
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Updated {formatDateTime(alert.updatedAt)}
      </p>
    </li>
  )
}
