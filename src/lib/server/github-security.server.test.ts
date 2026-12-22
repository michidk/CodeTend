import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { resetGitHubInstallationTokenCache } from '@/lib/github-app-auth'
import { captureGitHubSecurity } from '@/lib/server/github-security.server'

const repositoryUrl = 'https://github.com/example/project.git'
const base = {
  number: 12,
  state: 'open',
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-02T10:00:00Z',
}
const codeAlert = {
  ...base,
  html_url: 'https://malicious.example/alert',
  rule: {
    id: 'js/sql-injection',
    description: 'Database query depends on unchecked input',
    security_severity_level: 'high',
  },
  tool: { name: 'CodeQL' },
  most_recent_instance: {
    location: { path: 'src/query.ts', start_line: 42 },
    message: { text: 'Code snippets should not be retained' },
  },
}
const dependencyAlert = {
  ...base,
  dependency: {
    package: { name: 'example-package', ecosystem: 'npm' },
    manifest_path: 'bun.lock',
  },
  security_advisory: {
    ghsa_id: 'GHSA-test-1234-5678',
    summary: 'Unsafe dependency behavior',
    severity: 'critical',
  },
  security_vulnerability: { first_patched_version: { identifier: '2.0.1' } },
}
const secretAlert = {
  ...base,
  secret_type_display_name: 'Example API key',
  secret: 'this-raw-secret-must-never-be-stored',
  locations_url: 'https://api.github.com/secret-location',
}

function responseFor(input: string | URL | Request): Response {
  const url = String(input)
  return Response.json([
    url.includes('code-scanning')
      ? codeAlert
      : url.includes('dependabot')
        ? dependencyAlert
        : secretAlert,
  ])
}

const options = { env: { GITHUB_TOKEN: 'test-token' } }

describe('GitHub security capture', () => {
  test('normalizes all sources, filters the branch, and keeps only safe metadata', async () => {
    const calls: { url: URL; init?: RequestInit }[] = []
    const request = (async (input, init) => {
      calls.push({ url: new URL(String(input)), init })
      return responseFor(input)
    }) as typeof fetch

    const snapshot = await captureGitHubSecurity(
      repositoryUrl,
      'feature/security',
      { ...options, request },
    )

    expect(snapshot.repository).toBe('example/project')
    expect(snapshot.branch).toBe('feature/security')
    expect(snapshot.sources.map((source) => source.status)).toEqual([
      'complete',
      'complete',
      'complete',
    ])
    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(call.url.origin).toBe('https://api.github.com')
      expect(call.url.searchParams.get('state')).toBe('open')
      expect(call.init?.redirect).toBe('error')
      expect(new Headers(call.init?.headers).get('authorization')).toBe(
        'Bearer test-token',
      )
    }
    expect(calls[0]?.url.searchParams.get('ref')).toBe(
      'refs/heads/feature/security',
    )
    expect(calls[1]?.url.searchParams.has('ref')).toBe(false)
    expect(snapshot.sources[0]?.alerts[0]).toMatchObject({
      severity: 'high',
      path: 'src/query.ts',
      line: 42,
      tool: 'CodeQL',
      url: 'https://github.com/example/project/security/code-scanning/12',
    })
    expect(snapshot.sources[1]?.alerts[0]).toMatchObject({
      package: 'example-package',
      ecosystem: 'npm',
      severity: 'critical',
      patchedVersion: '2.0.1',
    })
    expect(snapshot.sources[2]?.alerts[0]).toMatchObject({
      severity: 'unknown',
      path: null,
      title: 'Example API key exposed',
      url: 'https://github.com/example/project/security/secret-scanning/12',
    })
    expect(JSON.stringify(snapshot)).not.toContain(secretAlert.secret)
    expect(JSON.stringify(snapshot)).not.toContain(secretAlert.locations_url)
    expect(JSON.stringify(snapshot)).not.toContain('Code snippets')
    expect(JSON.stringify(snapshot)).not.toContain('test-token')
    expect(JSON.stringify(snapshot)).not.toContain('malicious.example')
  })

  test('does not send credentials to unsupported or malformed repository URLs', async () => {
    let calls = 0
    const request = (async (_input: string | URL | Request) => {
      calls += 1
      return Response.json([])
    }) as typeof fetch
    for (const url of [
      'https://gitlab.com/example/project.git',
      'https://github.com.evil.example/example/project',
      'https://evil.github.com/example/project',
      'https://github.com:444/example/project',
      'https://token@github.com/example/project',
      'http://github.com/example/project',
      'https://github.com/example/project?token=hidden',
      'https://github.com/example/project/extra',
      'not-a-url',
    ]) {
      const snapshot = await captureGitHubSecurity(url, 'main', {
        ...options,
        request,
      })
      expect(snapshot.repository).toBeNull()
      expect(snapshot.sources).toEqual([])
    }
    expect(calls).toBe(0)
  })

  test('records missing configuration without making requests', async () => {
    const request = (async (
      _input: string | URL | Request,
    ): Promise<Response> => {
      throw new Error('must not fetch')
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      env: {},
      request,
    })
    expect(
      snapshot.sources.every((source) => source.status === 'not-configured'),
    ).toBe(true)
  })

  test('bounds in-flight source requests by caller cancellation', async () => {
    const controller = new AbortController()
    const request = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason)
        else
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          )
      })) as typeof fetch
    const capture = captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
      signal: controller.signal,
    })
    controller.abort(new Error('Caller stopped the capture'))
    const snapshot = await capture
    expect(
      snapshot.sources.every((source) => source.status === 'unavailable'),
    ).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('Caller stopped')
  })

  test('distinguishes disabled, forbidden, and failed sources independently', async () => {
    const request = (async (input) => {
      const url = String(input)
      if (url.includes('dependabot'))
        return Response.json(
          { message: 'Dependabot alerts are disabled for this repository.' },
          { status: 403 },
        )
      if (url.includes('secret-scanning'))
        return Response.json(
          { message: 'Resource not accessible by integration' },
          { status: 403 },
        )
      return Response.json(
        { message: 'Internal error containing sensitive data' },
        { status: 503 },
      )
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(snapshot.sources.map((source) => source.status)).toEqual([
      'unavailable',
      'disabled',
      'forbidden',
    ])
    expect(JSON.stringify(snapshot)).not.toContain('sensitive data')
    expect(snapshot.sources.every((source) => source.alerts.length === 0)).toBe(
      true,
    )
  })

  test('treats a 404 as unknown access rather than a clean result or disabled source', async () => {
    const request = (async (_input: string | URL | Request) =>
      Response.json({ message: 'Not Found' }, { status: 404 })) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(
      snapshot.sources.every((source) => source.status === 'forbidden'),
    ).toBe(true)
  })

  test('records rate limits without retrying or misreporting missing permissions', async () => {
    let calls = 0
    const request = (async (_input: string | URL | Request) => {
      calls += 1
      return Response.json(
        { message: 'rate limited' },
        { status: 403, headers: { 'x-ratelimit-remaining': '0' } },
      )
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(calls).toBe(3)
    expect(
      snapshot.sources.every(
        (source) =>
          source.status === 'unavailable' &&
          source.message?.includes('rate limit'),
      ),
    ).toBe(true)
  })

  test('follows bounded pagination and deduplicates alert numbers', async () => {
    const urls: URL[] = []
    const request = (async (input) => {
      const url = new URL(String(input))
      urls.push(url)
      if (!url.pathname.includes('code-scanning')) return Response.json([])
      if (url.searchParams.get('page') === '1') {
        return Response.json(
          Array.from({ length: 100 }, (_, index) => ({
            ...codeAlert,
            number: index + 1,
          })),
          { headers: { link: '<https://api.github.com/next>; rel="next"' } },
        )
      }
      return Response.json([
        { ...codeAlert, number: 100 },
        {
          ...codeAlert,
          number: 101,
          rule: { ...codeAlert.rule, security_severity_level: 'critical' },
        },
      ])
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(urls).toHaveLength(4)
    expect(snapshot.sources[0]?.status).toBe('complete')
    expect(snapshot.sources[0]?.alerts).toHaveLength(101)
    expect(snapshot.sources[0]?.alerts[0]?.number).toBe(101)
    expect(urls.at(-1)?.searchParams.get('page')).toBe('2')
  })

  test('keeps already captured alerts when a later page fails', async () => {
    const request = (async (input) => {
      const url = new URL(String(input))
      if (!url.pathname.includes('code-scanning')) return Response.json([])
      return url.searchParams.get('page') === '1'
        ? Response.json(
            Array.from({ length: 100 }, (_, index) => ({
              ...codeAlert,
              number: index + 1,
            })),
            { headers: { link: '<https://api.github.com/next>; rel="next"' } },
          )
        : new Response(null, { status: 502 })
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(snapshot.sources[0]?.status).toBe('partial')
    expect(snapshot.sources[0]?.alerts).toHaveLength(100)
    expect(snapshot.sources[1]?.status).toBe('complete')
  })

  test('follows short pages with next links without trusting their destination', async () => {
    const calls: URL[] = []
    const request = (async (input) => {
      const url = new URL(String(input))
      calls.push(url)
      if (!url.pathname.includes('code-scanning')) return Response.json([])
      return url.searchParams.get('page') === '1'
        ? Response.json([codeAlert], {
            headers: { link: '<https://untrusted.example/next>; rel="next"' },
          })
        : Response.json([{ ...codeAlert, number: 13 }])
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(snapshot.sources[0]?.status).toBe('complete')
    expect(snapshot.sources[0]?.alerts).toHaveLength(2)
    expect(calls).toHaveLength(4)
    expect(calls.every((url) => url.origin === 'https://api.github.com')).toBe(
      true,
    )
  })

  test('marks a capped source incomplete instead of claiming complete coverage', async () => {
    let calls = 0
    const request = (async (input) => {
      calls += 1
      const url = new URL(String(input))
      if (!url.pathname.includes('dependabot')) return Response.json([])
      const page = Number(url.searchParams.get('page'))
      return Response.json(
        Array.from({ length: 100 }, (_, index) => ({
          ...dependencyAlert,
          number: (page - 1) * 100 + index + 1,
        })),
        { headers: { link: '<https://api.github.com/next>; rel="next"' } },
      )
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(calls).toBe(12)
    expect(snapshot.sources[1]?.status).toBe('partial')
    expect(snapshot.sources[1]?.alerts).toHaveLength(1000)
    expect(snapshot.sources[1]?.message).toContain('1000')
  })

  test('does not invent severity from a code scanning rule error level', async () => {
    const request = (async (input) =>
      String(input).includes('code-scanning')
        ? Response.json([
            { ...codeAlert, rule: { id: 'custom-rule', severity: 'error' } },
          ])
        : Response.json([])) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(snapshot.sources[0]?.alerts[0]).toMatchObject({
      title: 'custom-rule',
      severity: 'unknown',
    })
  })

  test('records invalid responses and network errors without failing other sources', async () => {
    const request = (async (input) => {
      const url = String(input)
      if (url.includes('code-scanning'))
        return Response.json([{ number: 'bad' }])
      if (url.includes('secret-scanning'))
        throw new Error('private network details')
      return responseFor(input)
    }) as typeof fetch
    const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
      ...options,
      request,
    })
    expect(snapshot.sources.map((source) => source.status)).toEqual([
      'unavailable',
      'complete',
      'unavailable',
    ])
    expect(JSON.stringify(snapshot)).not.toContain('private network details')
  })

  test('uses the exact repository installation and prefers the App over a token', async () => {
    resetGitHubInstallationTokenCache()
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const calls: string[] = []
    const request = (async (input, init) => {
      const url = String(input)
      calls.push(url)
      const authorization = new Headers(init?.headers).get('Authorization')
      if (url.endsWith('/repos/example/project/installation')) {
        expect(authorization?.startsWith('Bearer ey')).toBe(true)
        return Response.json({ id: 789 })
      }
      if (url.endsWith('/app/installations/789/access_tokens'))
        return Response.json({
          token: 'installation-789',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        })
      expect(authorization).toBe('Bearer installation-789')
      return Response.json([])
    }) as typeof fetch
    try {
      const snapshot = await captureGitHubSecurity(repositoryUrl, 'main', {
        env: {
          GITHUB_APP_ID: '123',
          GITHUB_APP_PRIVATE_KEY: privateKey,
          GITHUB_TOKEN: 'fallback-must-not-be-used',
        },
        request,
      })
      expect(calls).toHaveLength(5)
      expect(
        snapshot.sources.every((source) => source.status === 'complete'),
      ).toBe(true)
      const forbidden = await captureGitHubSecurity(repositoryUrl, 'main', {
        env: {
          GITHUB_APP_ID: '123',
          GITHUB_APP_PRIVATE_KEY: privateKey,
          GITHUB_TOKEN: 'fallback-must-not-be-used',
        },
        request: (async (_input: string | URL | Request) =>
          new Response(null, { status: 404 })) as typeof fetch,
      })
      expect(
        forbidden.sources.every((source) => source.status === 'forbidden'),
      ).toBe(true)
    } finally {
      resetGitHubInstallationTokenCache()
    }
  })
})
