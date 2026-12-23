import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  totalUsageTokens,
  UsageBreakdown,
} from '@/components/health/usage-stats'

describe('usage display', () => {
  test('counts input and output once even when the input was cached', () => {
    const usage = {
      inputTokens: 5_272,
      outputTokens: 158,
      cacheReadTokens: 2_426,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0.0075146,
    }
    expect(totalUsageTokens(usage)).toBe(5_430)
    const markup = renderToStaticMarkup(<UsageBreakdown usage={usage} />)
    expect(markup).toContain('Input (includes cache)')
    expect(markup).toContain('Cache read')
    expect(markup).toContain('Cache write')
  })

  test('counts cache writes within input and preserves absent usage', () => {
    expect(
      totalUsageTokens({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheWriteTokens: 40,
        estimatedCostUsd: null,
      }),
    ).toBe(120)
    expect(
      totalUsageTokens({
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        estimatedCostUsd: null,
      }),
    ).toBeNull()
    expect(
      totalUsageTokens({
        inputTokens: 100,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        estimatedCostUsd: null,
      }),
    ).toBe(100)
  })
})
