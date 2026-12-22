import '@tanstack/react-start/server-only'

import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/db'
import { type Repository, scans } from '@/db/schema'
import { captureGitHubSecurity } from '@/lib/server/github-security.server'
import { withScanPersistenceLock } from '@/lib/server/scan-runtime.server'

export async function captureScanGitHubSecurity(
  scanId: number,
  repository: Pick<Repository, 'url' | 'branch'>,
  capture: typeof captureGitHubSecurity = captureGitHubSecurity,
): Promise<void> {
  await withScanPersistenceLock(scanId, async () => {
    const scan = await db.query.scans.findFirst({
      where: eq(scans.id, scanId),
      columns: {
        githubSecurity: true,
        status: true,
        branch: true,
        cancellationRequestedAt: true,
      },
    })
    if (
      !scan ||
      scan.githubSecurity ||
      scan.status !== 'running' ||
      scan.cancellationRequestedAt
    )
      return

    const githubSecurity = await capture(
      repository.url,
      scan.branch ?? repository.branch,
    )
    await db
      .update(scans)
      .set({ githubSecurity })
      .where(
        and(
          eq(scans.id, scanId),
          eq(scans.status, 'running'),
          isNull(scans.githubSecurity),
          isNull(scans.cancellationRequestedAt),
        ),
      )
  })
}
