import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { db, setDatabaseForTesting } from '@/db'
import * as schema from '@/db/schema'
import type { ScanCheckpoint, ScanResult } from '@/lib/eve-protocol'
import type { EnrichedScannerFinding } from '@/lib/findings'
import {
  decideFindingPatchImpl,
  generateFindingPatchImpl,
  persistPatchResult,
  recoverInterruptedPatches,
} from '@/lib/server/finding-patches.server'
import { reconcileScannerFindings } from '@/lib/server/finding-reconciliation.server'
import {
  updateFindingAsFixed,
  updateFindingDisposition,
} from '@/lib/server/finding-triage'
import { updateRepositoryAutomation } from '@/lib/server/repository-write.server'
import { startScan } from '@/lib/server/scan-admission.server'
import {
  recoverInterruptedScans,
  requestScanCancellation,
  requestScanCancellationWith,
} from '@/lib/server/scan-recovery.server'
import {
  persistScanCheckpoint,
  persistScanResult,
} from '@/lib/server/scan-result-ingestion.server'
import { runSchedulerTick } from '@/lib/server/scheduler.server'
import { verifyGitHubSecurityLifecycle } from './github-security-smoke'
import { verifyScheduleEditing } from './schedule-smoke'

const connectionString = process.env.DATABASE_URL
if (!connectionString) throw new Error('DATABASE_URL is required')

const client = postgres(connectionString, { max: 2 })
const rollback = new Error('rollback database smoke test')
const lifecycleDataDir = await mkdtemp(join(tmpdir(), 'codetend-lifecycle-'))
process.env.TECDEBT_DATA_DIR = lifecycleDataDir
process.env.GITNEXUS_ENABLED = 'false'
process.env.GITHUB_APP_ID = ''
process.env.GITHUB_APP_PRIVATE_KEY = ''
process.env.GITHUB_TOKEN = ''
setDatabaseForTesting(drizzle(client, { schema }))

try {
  const migrationFiles = (await readdir(resolve('drizzle'))).filter((file) =>
    /^\d+_.+\.sql$/.test(file),
  )
  const [migrationState] = await client<[{ applied: number }]>`
    select count(*)::int as applied from drizzle.__drizzle_migrations
  `
  if (migrationState.applied !== migrationFiles.length) {
    throw new Error(
      `Expected ${migrationFiles.length} migrations, found ${migrationState.applied}`,
    )
  }

  const requiredRepositoryScheduleColumns = [
    'schedule_enabled',
    'schedule_cron_expression',
    'next_scheduled_scan_at',
  ]
  const repositoryColumns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'repositories'
      and column_name = any(${requiredRepositoryScheduleColumns})
  `
  const presentRepositoryColumns = new Set(
    repositoryColumns.map((column) => column.column_name),
  )
  const missingRepositoryColumns = requiredRepositoryScheduleColumns.filter(
    (column) => !presentRepositoryColumns.has(column),
  )
  if (missingRepositoryColumns.length > 0) {
    throw new Error(
      `Missing repository schedule columns: ${missingRepositoryColumns.join(', ')}`,
    )
  }

  const requiredScheduleColumns = [
    'mode',
    'scans_per_day',
    'last_distributed_repository_id',
  ]
  const scheduleColumns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'scan_schedule_settings'
      and column_name = any(${requiredScheduleColumns})
  `
  const presentScheduleColumns = new Set(
    scheduleColumns.map((column) => column.column_name),
  )
  const missingScheduleColumns = requiredScheduleColumns.filter(
    (column) => !presentScheduleColumns.has(column),
  )
  if (missingScheduleColumns.length > 0) {
    throw new Error(
      `Missing scan schedule columns: ${missingScheduleColumns.join(', ')}`,
    )
  }

  const requiredFindingColumns = [
    'classification',
    'security_context',
    'root_cause',
    'code_evidence',
    'attack_path',
    'validation_plan',
    'remediation_tests',
    'preventive_controls',
    'vulnerability',
    'priority',
    'disposition',
    'disposition_note',
    'triaged_at',
  ]
  const columns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'findings'
      and column_name = any(${requiredFindingColumns})
  `
  const present = new Set(columns.map((column) => column.column_name))
  const missing = requiredFindingColumns.filter(
    (column) => !present.has(column),
  )
  if (missing.length > 0) {
    throw new Error(`Missing finding columns: ${missing.join(', ')}`)
  }

  const requiredScanColumns = [
    'github_security',
    'mode',
    'target',
    'max_cost_usd',
    'cancellation_requested_at',
    'coverage',
    'manifest',
  ]
  const scanColumns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'scans'
      and column_name = any(${requiredScanColumns})
  `
  const presentScanColumns = new Set(
    scanColumns.map((column) => column.column_name),
  )
  const missingScanColumns = requiredScanColumns.filter(
    (column) => !presentScanColumns.has(column),
  )
  if (missingScanColumns.length > 0) {
    throw new Error(`Missing scan columns: ${missingScanColumns.join(', ')}`)
  }

  const requiredTables = [
    'finding_events',
    'finding_patches',
    'finding_validations',
    'global_scanner_settings',
    'repository_security_profiles',
    'scan_artifacts',
    'scan_schedule_settings',
    'scheduled_repository_queue',
  ]
  const tables = await client<{ table_name: string }[]>`
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_name = any(${requiredTables})
  `
  const presentTables = new Set(tables.map((table) => table.table_name))
  const missingTables = requiredTables.filter(
    (table) => !presentTables.has(table),
  )
  if (missingTables.length > 0) {
    throw new Error(`Missing security tables: ${missingTables.join(', ')}`)
  }

  const scannerRunColumns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'scanner_runs'
      and column_name = 'scanner_definition'
  `
  if (scannerRunColumns.length !== 1) {
    throw new Error('Missing scanner run definition snapshot column')
  }

  const requiredPatchColumns = [
    'eve_session_id',
    'model',
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'estimated_cost_usd',
    'model_calls',
  ]
  const patchColumns = await client<{ column_name: string }[]>`
    select column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'finding_patches'
      and column_name = any(${requiredPatchColumns})
  `
  const presentPatchColumns = new Set(
    patchColumns.map((column) => column.column_name),
  )
  const missingPatchColumns = requiredPatchColumns.filter(
    (column) => !presentPatchColumns.has(column),
  )
  if (missingPatchColumns.length > 0) {
    throw new Error(`Missing patch columns: ${missingPatchColumns.join(', ')}`)
  }

  let activeConstraintEnforced = false
  await verifyScheduleEditing()

  try {
    await client.begin(async (transaction) => {
      const [repository] = await transaction<[{ id: number }]>`
        insert into repositories (name, url, branch)
        values ('database smoke test', 'https://github.com/example/test.git', 'main')
        returning id
      `
      await transaction`
        insert into scans (repository_id, status, trigger)
        values (${repository.id}, 'queued', 'manual')
      `
      const [scanDefaults] = await transaction<
        [{ mode: string; target: { kind?: string } }]
      >`
        select mode, target from scans
        where repository_id = ${repository.id}
      `
      if (
        scanDefaults.mode !== 'standard' ||
        scanDefaults.target.kind !== 'repository'
      ) {
        throw new Error('Scan mode or target defaults are invalid')
      }
      try {
        await transaction`
          insert into scans (repository_id, status, trigger)
          values (${repository.id}, 'running', 'manual')
        `
      } catch (error) {
        activeConstraintEnforced =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '23505'
      }
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
  if (!activeConstraintEnforced) {
    throw new Error('Active-scan uniqueness constraint was not enforced')
  }

  let activePatchConstraintEnforced = false
  try {
    await client.begin(async (transaction) => {
      const [repository] = await transaction<[{ id: number }]>`
        insert into repositories (name, url, branch)
        values ('patch smoke test', 'https://github.com/example/patch.git', 'main')
        returning id
      `
      const [finding] = await transaction<[{ id: number }]>`
        insert into findings (
          repository_id, scanner_id, fingerprint, title, severity, confidence,
          description, why_it_matters, recommendation, effort
        ) values (
          ${repository.id}, 'security', 'patch-smoke', 'Patch smoke finding',
          'high', 'high', 'Description', 'Impact', 'Recommendation', 'small'
        )
        returning id
      `
      await transaction`
        insert into finding_patches (finding_id, status, diff, summary)
        values (${finding.id}, 'generating', '', 'Generating')
      `
      try {
        await transaction`
          insert into finding_patches (finding_id, status, diff, summary)
          values (${finding.id}, 'proposed', 'diff', 'Proposed')
        `
      } catch (error) {
        activePatchConstraintEnforced =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === '23505'
      }
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
  if (!activePatchConstraintEnforced) {
    throw new Error('Active-patch uniqueness constraint was not enforced')
  }

  let lifecycleStateVerified = false
  try {
    await client.begin(async (transaction) => {
      const [repository] = await transaction<[{ id: number }]>`
        insert into repositories (name, url, branch)
        values ('lifecycle smoke test', 'https://github.com/example/lifecycle.git', 'main')
        returning id
      `
      const [scan] = await transaction<[{ id: number }]>`
        insert into scans (repository_id, status, trigger, phase, started_at)
        values (${repository.id}, 'running', 'manual', 'scanning', now())
        returning id
      `
      await transaction`
        insert into scanner_runs (scan_id, scanner_id, status, started_at)
        values (${scan.id}, 'reliability', 'running', now())
      `
      const [finding] = await transaction<[{ id: number }]>`
        insert into findings (
          repository_id, scanner_id, fingerprint, state, title, severity,
          confidence, description, why_it_matters, recommendation, effort,
          first_seen_scan_id, last_seen_scan_id
        ) values (
          ${repository.id}, 'reliability', 'retry-safe-event', 'new',
          'Retry-safe event', 'high', 'high', 'Description', 'Impact',
          'Recommendation', 'small', ${scan.id}, ${scan.id}
        )
        returning id
      `

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await transaction`
          insert into finding_events (
            finding_id, scan_id, kind, actor, from_state, to_state
          ) values (
            ${finding.id}, ${scan.id}, 'detected', 'scanner', null, 'new'
          )
          on conflict do nothing
        `
      }
      const [eventCount] = await transaction<[{ count: number }]>`
        select count(*)::int as count
        from finding_events
        where finding_id = ${finding.id}
          and scan_id = ${scan.id}
          and kind = 'detected'
      `
      if (eventCount.count !== 1) {
        throw new Error('Retried finding event was not idempotent')
      }

      await transaction`
        update scans
        set cancellation_requested_at = now(), phase = 'cancelling'
        where id = ${scan.id} and status in ('queued', 'running')
      `
      await transaction`
        update scans
        set status = 'cancelled', phase = 'cancelled', progress = null,
            error = null, finished_at = now()
        where id = ${scan.id} and status in ('queued', 'running')
      `
      await transaction`
        update scanner_runs
        set status = 'cancelled', error = null, finished_at = now()
        where scan_id = ${scan.id} and status in ('pending', 'running')
      `
      const [terminalState] = await transaction<
        [{ scan_status: string; run_status: string }]
      >`
        select scans.status as scan_status, scanner_runs.status as run_status
        from scans
        join scanner_runs on scanner_runs.scan_id = scans.id
        where scans.id = ${scan.id}
      `
      lifecycleStateVerified =
        terminalState.scan_status === 'cancelled' &&
        terminalState.run_status === 'cancelled'
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  }
  if (!lifecycleStateVerified) {
    throw new Error('Cancellation did not terminate the scan and scanner run')
  }

  await verifyGitHubSecurityLifecycle()

  const lifecycleRepositoryName = `lifecycle-services-${Date.now()}`
  const [lifecycleRepository] = await client<[{ id: number }]>`
    insert into repositories (name, url, branch)
    values (
      ${lifecycleRepositoryName},
      'https://github.com/example/lifecycle-services.git',
      'main'
    )
    returning id
  `
  try {
    const [sourceScan] = await client<[{ id: number }]>`
      insert into scans (
        repository_id, status, trigger, phase, commit_sha, branch, finished_at
      ) values (
        ${lifecycleRepository.id}, 'completed', 'manual', 'done',
        '0123456789abcdef0123456789abcdef01234567', 'main', now()
      )
      returning id
    `
    await client`
      insert into scanner_runs (scan_id, scanner_id, status, started_at, finished_at)
      values (${sourceScan.id}, 'reliability', 'completed', now(), now())
    `
    const finding: EnrichedScannerFinding = {
      fingerprint: 'service-lifecycle-finding',
      title: 'Service lifecycle finding',
      severity: 'high',
      confidence: 'high',
      description: 'A finding used to exercise persisted lifecycle services.',
      whyItMatters: 'State, occurrence, and event writes must agree.',
      recommendation: 'Persist the transition atomically.',
      effort: 'small',
      subject: { kind: 'file', path: 'src/example.ts' },
      evidence: [
        {
          kind: 'file',
          path: 'src/example.ts',
          startLine: 1,
          summary: 'Representative lifecycle evidence.',
        },
      ],
      locations: [{ path: 'src/example.ts', startLine: 1 }],
      priorityReasons: [],
    }
    const scannerResult = (fresh: readonly EnrichedScannerFinding[]) => ({
      summary: 'Lifecycle smoke result.',
      findings: [...fresh],
      hypothesisVerdicts: [],
      investigation: {
        strategy: 'Exercise the persisted lifecycle.',
        focusAreas: [],
        evidence: [],
        blindSpots: [],
        confidence: 'high' as const,
      },
      coverage: {
        completeness: 'complete' as const,
        reviewed: [],
        deferred: [],
        excluded: [],
        openQuestions: [],
      },
    })

    const reconciliation = await reconcileScannerFindings({
      repositoryId: lifecycleRepository.id,
      scanId: sourceScan.id,
      scannerId: 'reliability',
      result: scannerResult([finding]),
      target: { kind: 'repository' },
    })
    const reconciledFinding = reconciliation.findings[0]
    if (!reconciledFinding || reconciliation.counts.new !== 1) {
      throw new Error('Finding reconciliation did not create the finding')
    }
    const [reconciliationRows] = await client<
      [{ occurrences: number; events: number }]
    >`
      select
        (select count(*)::int from finding_occurrences
          where finding_id = ${reconciledFinding.id}) as occurrences,
        (select count(*)::int from finding_events
          where finding_id = ${reconciledFinding.id}) as events
    `
    if (
      reconciliationRows.occurrences !== 1 ||
      reconciliationRows.events !== 1
    ) {
      throw new Error('Reconciliation omitted its occurrence or history event')
    }

    const repeatedReconciliation = await reconcileScannerFindings({
      repositoryId: lifecycleRepository.id,
      scanId: sourceScan.id,
      scannerId: 'reliability',
      result: scannerResult([finding]),
      target: { kind: 'repository' },
    })
    const [afterRepeatedReconciliation] = await client<
      [{ state: string; occurrences: number; events: number }]
    >`
      select
        findings.state,
        (select count(*)::int from finding_occurrences
          where finding_id = findings.id) as occurrences,
        (select count(*)::int from finding_events
          where finding_id = findings.id) as events
      from findings
      where findings.id = ${reconciledFinding.id}
    `
    if (
      repeatedReconciliation.counts.new !== 1 ||
      repeatedReconciliation.findings[0]?.state !== 'new' ||
      afterRepeatedReconciliation.state !== 'new' ||
      afterRepeatedReconciliation.occurrences !== 1 ||
      afterRepeatedReconciliation.events !== 1
    ) {
      throw new Error(
        'Repeated reconciliation changed persisted lifecycle state',
      )
    }

    const repositoryRecord = await db.query.repositories.findFirst({
      where: (table, { eq }) => eq(table.id, lifecycleRepository.id),
    })
    if (!repositoryRecord) throw new Error('Lifecycle repository disappeared')
    const [ingestionScan] = await client<[{ id: number }]>`
      insert into scans (
        repository_id, status, trigger, phase, branch, target, started_at
      ) values (
        ${lifecycleRepository.id}, 'running', 'manual', 'scanning', 'main',
        '{"kind":"repository"}'::jsonb, now()
      )
      returning id
    `
    await client`
      insert into scanner_runs (scan_id, scanner_id, status, started_at)
      values (${ingestionScan.id}, 'ci-security', 'running', now())
    `
    const ingestionFinding = {
      ...finding,
      fingerprint: 'checkpoint-result-idempotency',
      title: 'Checkpoint result idempotency',
    }
    const ingestionOutcome = {
      scannerId: 'ci-security',
      status: 'completed' as const,
      result: scannerResult([ingestionFinding]),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    }
    const commitSha = 'abcdef0123456789abcdef0123456789abcdef01'
    const knowledge = {
      refreshed: false,
      overview: '',
      summary: {
        languages: [],
        frameworks: [],
        subsystems: [],
        concepts: [],
      },
      sources: [],
      reason: 'Lifecycle smoke fixture.',
      dependencyGraph: {
        edges: [],
        cycles: [],
        cycleStatus: 'unavailable' as const,
        componentCount: null,
      },
    }
    const securityProfile = {
      projectOverview: '',
      assets: [],
      entryPoints: [],
      trustBoundaries: [],
      authAssumptions: [],
      sensitiveDataPaths: [],
      privilegedActions: [],
      securityInvariants: [],
      priorities: [],
      exclusions: [],
    }
    const gitnexusIndex = {
      repository: `repo-${lifecycleRepository.id}`,
      commitSha,
      indexedAt: new Date().toISOString(),
      refreshMode: 'reused' as const,
      cliVersion: '1.6.12',
      schemaVersion: 4,
      stats: {
        files: 1,
        nodes: 2,
        edges: 1,
        communities: 0,
        processes: 0,
        embeddings: 0,
      },
      capabilities: {
        graph: { provider: 'ladybugdb', status: 'available' },
      },
    }
    const checkpoint: ScanCheckpoint = {
      version: 1,
      requestFingerprint: 'lifecycle-smoke-request',
      scanId: ingestionScan.id,
      commitSha,
      fileCount: 1,
      gitnexusUsed: true,
      gitnexusIndex,
      knowledge,
      securityProfile: { profile: securityProfile, generated: false },
      dependencyAudit: {
        status: 'unavailable',
        error: 'Disabled for lifecycle smoke test.',
        exploitabilityAssessments: [],
      },
      scanners: [ingestionOutcome],
      updatedAt: new Date().toISOString(),
    }
    await persistScanCheckpoint(ingestionScan.id, repositoryRecord, checkpoint)
    const [checkpointState] = await client<[{ count: number }]>`
      select count(*)::int as count from finding_occurrences where scan_id = ${ingestionScan.id}
    `
    if (checkpointState.count !== 0)
      throw new Error('Unreviewed checkpoint findings were published')
    const finalResult: ScanResult = {
      ...checkpoint,
      scanners: [
        {
          ...ingestionOutcome,
          result: {
            ...ingestionOutcome.result,
            findings: [
              {
                ...ingestionFinding,
                severity: 'critical',
                confidence: 'high',
                exploitability: {
                  verdict: 'confirmed',
                  rationale:
                    'Workflow source reaches a privileged execution sink.',
                },
              },
            ],
          },
        },
      ],
      investigation: scannerResult([]).investigation,
      coverage: scannerResult([]).coverage,
      validations: [],
      finishedAt: new Date().toISOString(),
    }
    await persistScanResult(ingestionScan.id, repositoryRecord, finalResult)
    await persistScanResult(ingestionScan.id, repositoryRecord, finalResult)
    const [reviewedState] = await client<
      [{ verdict: string; priority: string; score: number; grade: string }]
    >`
      select f.exploitability ->> 'verdict' as verdict, f.priority,
        s.overall_score as score, s.grade
      from findings f join scans s on s.id = ${ingestionScan.id}
      where f.repository_id = ${lifecycleRepository.id} and f.fingerprint = ${ingestionFinding.fingerprint}
    `
    if (
      reviewedState.verdict !== 'confirmed' ||
      !reviewedState.priority ||
      reviewedState.score !== 39 ||
      reviewedState.grade !== 'F'
    ) {
      throw new Error(
        'Reviewed CI evidence, priority enrichment or critical score cap was lost during ingestion',
      )
    }
    const [persistedGitNexus] = await client<
      [{ gitnexusUsed: boolean; gitnexusIndex: typeof gitnexusIndex }]
    >`
      select
        gitnexus_used as "gitnexusUsed",
        gitnexus_index as "gitnexusIndex"
      from scans
      where id = ${ingestionScan.id}
    `
    if (
      !persistedGitNexus.gitnexusUsed ||
      persistedGitNexus.gitnexusIndex.commitSha !== commitSha ||
      persistedGitNexus.gitnexusIndex.refreshMode !== 'reused'
    ) {
      throw new Error('GitNexus index metadata was not persisted')
    }
    const [ingestionState] = await client<
      [{ id: number; state: string; occurrences: number; events: number }]
    >`
      select
        findings.id,
        findings.state,
        (select count(*)::int from finding_occurrences
          where finding_id = findings.id) as occurrences,
        (select count(*)::int from finding_events
          where finding_id = findings.id) as events
      from findings
      where repository_id = ${lifecycleRepository.id}
        and scanner_id = 'ci-security'
        and fingerprint = ${ingestionFinding.fingerprint}
    `
    if (
      ingestionState.state !== 'new' ||
      ingestionState.occurrences !== 1 ||
      ingestionState.events !== 1
    ) {
      throw new Error('Checkpoint and final ingestion were not idempotent')
    }

    const persistOutcomeFixture = async (
      scannerIds: readonly string[],
      outcomes: ScanResult['scanners'],
    ) => {
      const [scan] = await client<[{ id: number }]>`
        insert into scans (
          repository_id, status, trigger, phase, branch, target, started_at
        ) values (
          ${lifecycleRepository.id}, 'running', 'manual', 'scanning', 'main',
          '{"kind":"repository"}'::jsonb, now()
        )
        returning id
      `
      for (const scannerId of scannerIds) {
        await client`
          insert into scanner_runs (scan_id, scanner_id, status, started_at)
          values (${scan.id}, ${scannerId}, 'running', now())
        `
      }
      await persistScanResult(scan.id, repositoryRecord, {
        ...finalResult,
        scanId: scan.id,
        scanners: outcomes,
        finishedAt: new Date().toISOString(),
      })
      const [state] = await client<[{ status: string; error: string | null }]>`
        select status, error from scans where id = ${scan.id}
      `
      return state
    }
    const outcomeTime = new Date().toISOString()
    const completedOutcome = {
      scannerId: 'reliability',
      status: 'completed' as const,
      result: scannerResult([]),
      startedAt: outcomeTime,
      finishedAt: outcomeTime,
    }
    const failedOutcome = (scannerId: string) => ({
      scannerId,
      status: 'failed' as const,
      error: `${scannerId} fixture failure`,
      startedAt: outcomeTime,
      finishedAt: outcomeTime,
    })
    const partialState = await persistOutcomeFixture(
      ['reliability', 'tests'],
      [completedOutcome, failedOutcome('tests')],
    )
    if (partialState.status !== 'partial') {
      throw new Error('Mixed scanner outcomes did not produce a partial scan')
    }
    const failedState = await persistOutcomeFixture(
      ['complexity', 'tests'],
      [failedOutcome('complexity'), failedOutcome('tests')],
    )
    if (
      failedState.status !== 'failed' ||
      failedState.error !== 'Every scanner failed.'
    ) {
      throw new Error('All scanner failures did not fail the scan')
    }

    await client`
      update scan_schedule_settings
      set scan_concurrency = 0, fix_concurrency = 0
      where id = 1
    `
    const admittedScanId = await startScan(lifecycleRepository.id, 'schedule')
    if (!admittedScanId) throw new Error('Scheduled scan was not admitted')
    const duplicateScanId = await startScan(lifecycleRepository.id, 'schedule')
    if (duplicateScanId !== null) {
      throw new Error('Duplicate active scan was admitted')
    }
    await requestScanCancellation(admittedScanId)
    const [cancelledAdmission] = await client<[{ status: string }]>`
      select status from scans where id = ${admittedScanId}
    `
    if (cancelledAdmission.status !== 'cancelled') {
      throw new Error('Queued scan cancellation did not finalize')
    }

    const [attachedScan] = await client<[{ id: number }]>`
      insert into scans (
        repository_id, status, trigger, phase, branch, target,
        eve_session_id, started_at
      ) values (
        ${lifecycleRepository.id}, 'running', 'manual', 'scanning', 'main',
        '{"kind":"repository"}'::jsonb, 'fixture-session', now()
      )
      returning id
    `
    let cancelledSession: string | null = null
    await requestScanCancellationWith(attachedScan.id, async (sessionId) => {
      cancelledSession = sessionId
    })
    const [attachedCancellation] = await client<
      [{ status: string; phase: string; requested: boolean }]
    >`
      select status, phase, cancellation_requested_at is not null as requested
      from scans where id = ${attachedScan.id}
    `
    if (
      cancelledSession !== 'fixture-session' ||
      attachedCancellation.status !== 'running' ||
      attachedCancellation.phase !== 'cancelling' ||
      !attachedCancellation.requested
    ) {
      throw new Error('Attached-session cancellation was not cooperative')
    }
    await recoverInterruptedScans({ waitForCompletion: true })

    const admittedPatch = await generateFindingPatchImpl(ingestionState.id)
    const [queuedPatch] = await client<[{ status: string }]>`
      select status from finding_patches where id = ${admittedPatch.patchId}
    `
    if (queuedPatch.status !== 'queued') {
      throw new Error('Finding patch was not durably queued')
    }
    let duplicatePatchRejected = false
    try {
      await generateFindingPatchImpl(ingestionState.id)
    } catch {
      duplicatePatchRejected = true
    }
    if (!duplicatePatchRejected) {
      throw new Error('Duplicate active finding patch was admitted')
    }
    await client`
      update finding_patches set status = 'rejected'
      where id = ${admittedPatch.patchId}
    `

    let atomicFailureObserved = false
    try {
      await reconcileScannerFindings({
        repositoryId: lifecycleRepository.id,
        scanId: 2_000_000_000,
        scannerId: 'reliability',
        result: scannerResult([{ ...finding, severity: 'low' }]),
        target: { kind: 'repository' },
      })
    } catch {
      atomicFailureObserved = true
    }
    const [afterFailedReconciliation] = await client<[{ severity: string }]>`
      select severity from findings where id = ${reconciledFinding.id}
    `
    if (
      !atomicFailureObserved ||
      afterFailedReconciliation.severity !== 'high'
    ) {
      throw new Error('Failed reconciliation was not rolled back atomically')
    }

    const [patch] = await client<[{ id: number }]>`
      insert into finding_patches (
        finding_id, source_scan_id, status, diff, summary
      ) values (
        ${reconciledFinding.id}, ${sourceScan.id}, 'generating', '', 'Generating'
      )
      returning id
    `
    const proposedResult = {
      patchId: patch.id,
      status: 'proposed' as const,
      summary: 'Generated a reviewable patch.',
      diff: 'diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new\n',
      changedFiles: ['src/example.ts'],
      testRecommendations: ['Run the focused lifecycle test.'],
      verification: null,
      finishedAt: new Date().toISOString(),
    }
    await persistPatchResult(patch.id, proposedResult)
    const accepted = await decideFindingPatchImpl({
      patchId: patch.id,
      decision: 'accepted',
    })
    if (accepted.status !== 'accepted') {
      throw new Error('Reviewable patch was not accepted')
    }

    const [recoveringPatch] = await client<[{ id: number }]>`
      insert into finding_patches (
        finding_id, source_scan_id, status, diff, summary, eve_session_id
      ) values (
        ${reconciledFinding.id}, ${sourceScan.id}, 'generating', '',
        'Recovering', 'lifecycle-smoke-session'
      )
      returning id
    `
    await mkdir(join(lifecycleDataDir, 'results'), { recursive: true })
    await writeFile(
      join(lifecycleDataDir, 'results', `patch-${recoveringPatch.id}.json`),
      JSON.stringify({
        ...proposedResult,
        patchId: recoveringPatch.id,
        status: 'verified',
      }),
    )
    await recoverInterruptedPatches({ waitForCompletion: true })
    const [recoveredPatch] = await client<[{ status: string }]>`
      select status from finding_patches where id = ${recoveringPatch.id}
    `
    if (recoveredPatch.status !== 'verified') {
      throw new Error('Interrupted patch result was not recovered')
    }
    await decideFindingPatchImpl({
      patchId: recoveringPatch.id,
      decision: 'rejected',
    })

    await updateFindingDisposition({
      findingId: reconciledFinding.id,
      disposition: 'accepted_risk',
      note: 'Accepted only for this lifecycle smoke fixture.',
    })
    await updateFindingDisposition({
      findingId: reconciledFinding.id,
      disposition: null,
      note: '',
    })
    await updateFindingAsFixed({
      findingId: reconciledFinding.id,
      note: 'Fixed by the lifecycle smoke fixture.',
    })
    const [operatorTransitions] = await client<
      [{ state: string; events: number }]
    >`
      select
        findings.state,
        (select count(*)::int from finding_events
          where finding_id = findings.id and actor = 'operator') as events
      from findings
      where findings.id = ${reconciledFinding.id}
    `
    if (
      operatorTransitions.state !== 'resolved' ||
      operatorTransitions.events !== 3
    ) {
      throw new Error(
        'Operator transitions did not persist atomic audit events',
      )
    }

    const [cancelledScan] = await client<[{ id: number }]>`
      insert into scans (
        repository_id, status, trigger, phase, branch,
        cancellation_requested_at, started_at
      ) values (
        ${lifecycleRepository.id}, 'running', 'manual', 'cancelling', 'main',
        now(), now()
      )
      returning id
    `
    await client`
      insert into scanner_runs (scan_id, scanner_id, status, started_at)
      values (${cancelledScan.id}, 'reliability', 'running', now())
    `
    await recoverInterruptedScans({ waitForCompletion: true })
    const [recoveredCancellation] = await client<
      [{ scan_status: string; run_status: string }]
    >`
      select scans.status as scan_status, scanner_runs.status as run_status
      from scans
      join scanner_runs on scanner_runs.scan_id = scans.id
      where scans.id = ${cancelledScan.id}
    `
    if (
      recoveredCancellation.scan_status !== 'cancelled' ||
      recoveredCancellation.run_status !== 'cancelled'
    ) {
      throw new Error('Restart recovery did not finalize cancellation')
    }

    await client`
      insert into scan_schedule_settings (
        id, enabled, mode, cron_expression, next_run_at,
        last_dispatched_at, cooldown_minutes
      ) values (
        1, true, 'cron', '0 2 * * *', now() - interval '1 minute',
        now(), 60
      )
      on conflict (id) do update set
        enabled = excluded.enabled,
        mode = excluded.mode,
        cron_expression = excluded.cron_expression,
        next_run_at = excluded.next_run_at,
        last_dispatched_at = excluded.last_dispatched_at,
        cooldown_minutes = excluded.cooldown_minutes
    `
    await runSchedulerTick()
    const [scheduled] = await client<[{ queued: number }]>`
      select count(*)::int as queued
      from scheduled_repository_queue
      where repository_id = ${lifecycleRepository.id}
    `
    if (scheduled.queued !== 1) {
      throw new Error('Scheduler tick did not durably enqueue the repository')
    }
    // Keep admitted scans queued so this dispatch check makes no model calls.
    await client`update scan_schedule_settings set scan_concurrency = 0,
      mode = 'distributed', next_run_at = now() - interval '1 minute',
      last_dispatched_at = null, cooldown_minutes = 0 where id = 1`
    await client`delete from scheduled_repository_queue`
    const extraScheduleRepos = await db
      .insert(schema.repositories)
      .values([
        {
          name: 'older-automatic',
          url: 'https://github.com/test/older.git',
          createdAt: new Date('2000-01-01'),
        },
        {
          name: 'future-custom',
          url: 'https://github.com/test/custom.git',
          createdAt: new Date('1990-01-01'),
          scheduleCronExpression: '0 3 * * *',
          nextScheduledScanAt: new Date('2099-01-01'),
        },
      ])
      .returning()
    try {
      await db
        .insert(schema.schedulePositionOverrides)
        .values({ repositoryId: lifecycleRepository.id, position: -1023.5 })
      await runSchedulerTick()
      const dispatched = await db.query.scans.findFirst({
        where: (table, { and, eq }) =>
          and(
            eq(table.repositoryId, lifecycleRepository.id),
            eq(table.status, 'queued'),
            eq(table.trigger, 'schedule'),
          ),
      })
      if (!dispatched)
        throw new Error(
          'Manual priority did not select the next distributed scan',
        )
      if (
        await db.$count(
          schema.schedulePositionOverrides,
          eq(
            schema.schedulePositionOverrides.repositoryId,
            lifecycleRepository.id,
          ),
        )
      )
        throw new Error(
          'Scheduled dispatch did not consume its manual override',
        )
      if (await db.$count(schema.scheduledRepositoryQueue))
        throw new Error(
          'Distributed tick queued an untouched or not-yet-due custom repository',
        )
      await db
        .update(schema.scans)
        .set({ status: 'cancelled', finishedAt: new Date() })
        .where(eq(schema.scans.id, dispatched.id))
    } finally {
      for (const repository of extraScheduleRepos)
        await db
          .delete(schema.repositories)
          .where(eq(schema.repositories.id, repository.id))
      await client`update scan_schedule_settings set scan_concurrency = 2, mode = 'cron', cooldown_minutes = 60 where id = 1`
    }

    const historyBefore = await db.$count(
      schema.scans,
      eq(schema.scans.repositoryId, lifecycleRepository.id),
    )
    const archived = await updateRepositoryAutomation({
      id: lifecycleRepository.id,
      action: 'archive',
    })
    if (
      !archived.archived ||
      archived.scheduleEnabled ||
      archived.nextScheduledScanAt !== null
    ) {
      throw new Error('Archiving did not disable automatic scanning')
    }
    const queueAfter = await db.$count(
      schema.scheduledRepositoryQueue,
      eq(schema.scheduledRepositoryQueue.repositoryId, lifecycleRepository.id),
    )
    const historyAfter = await db.$count(
      schema.scans,
      eq(schema.scans.repositoryId, lifecycleRepository.id),
    )
    if (queueAfter !== 0 || historyBefore !== historyAfter)
      throw new Error(
        'Archiving did not preserve history and clear scheduled work',
      )
    if ((await startScan(lifecycleRepository.id, 'schedule')) !== null)
      throw new Error('Archived repository admitted a scheduled scan')
    let rejected = false
    try {
      await updateRepositoryAutomation({
        id: lifecycleRepository.id,
        action: 'schedule',
        enabled: true,
      })
    } catch {
      rejected = true
    }
    if (!rejected)
      throw new Error('Archived repository allowed automatic scanning')
    const restored = await updateRepositoryAutomation({
      id: lifecycleRepository.id,
      action: 'restore',
    })
    if (restored.archived || restored.scheduleEnabled)
      throw new Error('Restore enabled automatic scans')
    const enabled = await updateRepositoryAutomation({
      id: lifecycleRepository.id,
      action: 'schedule',
      enabled: true,
    })
    if (!enabled.scheduleEnabled)
      throw new Error('Automatic scanning could not be enabled')
    const disabled = await updateRepositoryAutomation({
      id: lifecycleRepository.id,
      action: 'schedule',
      enabled: false,
    })
    if (disabled.scheduleEnabled)
      throw new Error('Automatic scanning could not be disabled')
    if ((await startScan(lifecycleRepository.id, 'schedule')) !== null)
      throw new Error('Paused repository admitted a scheduled scan')
  } finally {
    await client`
      delete from repositories where id = ${lifecycleRepository.id}
    `
    await client`
      update scan_schedule_settings
      set enabled = false, next_run_at = null, last_dispatched_at = null
      where id = 1
    `
  }

  console.log(
    `Database smoke test passed (${migrationFiles.length} migrations, security schema present, active constraints, lifecycle services, recovery, and scheduling verified)`,
  )
} finally {
  setDatabaseForTesting(undefined)
  await rm(lifecycleDataDir, { recursive: true, force: true })
  await client.end()
}
