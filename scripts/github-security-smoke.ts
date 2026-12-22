import { isDeepStrictEqual } from 'node:util'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { repositories, scans } from '@/db/schema'
import type { GitHubSecuritySnapshot } from '@/lib/github-security'
import { getScanArtifact, sealScanArtifacts } from '@/lib/server/scan-artifacts'
import { captureScanGitHubSecurity } from '@/lib/server/scan-github-security.server'

export async function verifyGitHubSecurityLifecycle(): Promise<void> {
  const [repository] = await db
    .insert(repositories)
    .values({
      name: 'github-security-smoke',
      url: 'https://github.com/example/security-smoke.git',
      branch: 'main',
    })
    .returning()
  if (!repository)
    throw new Error('GitHub security smoke repository was not created')
  let capturedScanId = 0
  try {
    const [scan] = await db
      .insert(scans)
      .values({
        repositoryId: repository.id,
        status: 'running',
        branch: 'release',
        commitSha: 'abcdef0123456789abcdef0123456789abcdef01',
      })
      .returning()
    if (!scan || scan.githubSecurity !== null)
      throw new Error('Scans without a GitHub capture must remain nullable')
    capturedScanId = scan.id
    const snapshot: GitHubSecuritySnapshot = {
      repository: 'example/security-smoke',
      branch: 'release',
      capturedAt: new Date().toISOString(),
      sources: [
        {
          source: 'dependabot',
          status: 'complete',
          message: null,
          alerts: [
            {
              number: 7,
              title: 'Dependency advisory',
              severity: 'high',
              url: 'https://github.com/example/security-smoke/security/dependabot/7',
              path: 'bun.lock',
              line: null,
              ruleId: 'GHSA-test-1234-5678',
              tool: null,
              package: 'example-package',
              ecosystem: 'npm',
              patchedVersion: '1.0.1',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        },
      ],
    }
    let captures = 0
    const capture = async (url: string, branch: string) => {
      captures += 1
      if (url !== repository.url || branch !== 'release')
        throw new Error('Capture did not use the scan’s repository and branch')
      return snapshot
    }
    await Promise.all([
      captureScanGitHubSecurity(scan.id, repository, capture),
      captureScanGitHubSecurity(scan.id, repository, capture),
    ])
    const captured = await db.query.scans.findFirst({
      where: eq(scans.id, scan.id),
    })
    if (
      captures !== 1 ||
      !isDeepStrictEqual(captured?.githubSecurity, snapshot)
    )
      throw new Error('GitHub capture was not persisted idempotently')

    await sealScanArtifacts(scan.id)
    for (const kind of ['findings', 'report'] as const) {
      const artifact = await getScanArtifact(scan.id, kind)
      if (
        !artifact ||
        !isDeepStrictEqual(
          JSON.parse(artifact.contents).githubSecurity,
          snapshot,
        )
      )
        throw new Error(`GitHub snapshot was lost from the ${kind} export`)
    }
    await db
      .update(scans)
      .set({ status: 'completed' })
      .where(eq(scans.id, scan.id))
    await captureScanGitHubSecurity(scan.id, repository, async () => {
      throw new Error('Completed captures must be immutable')
    })

    const [cancelled] = await db
      .insert(scans)
      .values({
        repositoryId: repository.id,
        status: 'running',
        branch: 'main',
      })
      .returning()
    if (!cancelled) throw new Error('Cancellation fixture was not created')
    await captureScanGitHubSecurity(cancelled.id, repository, async () => {
      await db
        .update(scans)
        .set({ cancellationRequestedAt: new Date() })
        .where(eq(scans.id, cancelled.id))
      return snapshot
    })
    const afterCancellation = await db.query.scans.findFirst({
      where: eq(scans.id, cancelled.id),
    })
    if (afterCancellation?.githubSecurity !== null)
      throw new Error('An in-flight GitHub capture ignored scan cancellation')
    await db
      .update(scans)
      .set({ status: 'cancelled' })
      .where(eq(scans.id, cancelled.id))
    await captureScanGitHubSecurity(cancelled.id, repository, async () => {
      throw new Error('Cancelled scans must not capture GitHub data')
    })
    const previous = await db.query.scans.findFirst({
      where: eq(scans.id, scan.id),
    })
    if (!isDeepStrictEqual(previous?.githubSecurity, snapshot))
      throw new Error('A later scan changed the previous GitHub snapshot')
  } finally {
    await db.delete(repositories).where(eq(repositories.id, repository.id))
  }
  if (await db.query.scans.findFirst({ where: eq(scans.id, capturedScanId) }))
    throw new Error('Repository deletion did not remove GitHub scan snapshots')
}
