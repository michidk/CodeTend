import { describe, expect, test } from 'bun:test'
import {
  addUsage,
  estimateCostUsd,
  isPricedModel,
  normalizeModelId,
  totalTokens,
  ZERO_USAGE,
} from '@/lib/ai-pricing'

describe('AI pricing', () => {
  test('normalizes provider prefixes and dated Anthropic model ids', () => {
    expect(normalizeModelId('anthropic/claude-sonnet-4-5-20250929')).toBe(
      'claude-sonnet-4-5',
    )
    expect(isPricedModel('claude-sonnet-4-5-20250929')).toBe(true)
    expect(isPricedModel('custom-model')).toBe(false)
  })

  test('prices input, output and cache token classes', () => {
    const cost = estimateCostUsd('gpt-5.6-sol', {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
    })

    expect(cost).toBeCloseTo(0.0063, 10)
  })

  test('prices Sonnet 5.5 gateway and dated IDs with its cache rates', () => {
    for (const model of [
      'claude-sonnet-5-5',
      'openai/claude/claude-sonnet-5-5',
      'anthropic/claude-sonnet-5-5-20261001',
    ]) {
      expect(isPricedModel(model)).toBe(true)
      expect(
        estimateCostUsd(model, {
          inputTokens: 3_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: 1_000_000,
        }),
      ).toBeCloseTo(14.6, 10)
      expect(estimateCostUsd(model, ZERO_USAGE, 0.42)).toBe(0.42)
    }
  })

  test('prefers a provider cost and leaves unknown models unpriced', () => {
    expect(estimateCostUsd('custom-model', ZERO_USAGE)).toBeNull()
    expect(estimateCostUsd('custom-model', ZERO_USAGE, 0.42)).toBe(0.42)
    expect(estimateCostUsd('custom-model', ZERO_USAGE, -1)).toBe(0)
  })

  test('adds and totals usage', () => {
    const usage = addUsage(
      {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
      },
      {
        inputTokens: 20,
        outputTokens: 4,
        cacheReadTokens: 6,
        cacheWriteTokens: 2,
      },
    )

    expect(usage).toEqual({
      inputTokens: 30,
      outputTokens: 6,
      cacheReadTokens: 9,
      cacheWriteTokens: 3,
    })
    expect(totalTokens(usage)).toBe(36)
  })

  test('reproduces Roastbook scan 133 without charging cache reads twice', () => {
    const usage = {
      inputTokens: 5_272,
      outputTokens: 158,
      cacheReadTokens: 2_426,
      cacheWriteTokens: 0,
    }
    expect(totalTokens(usage)).toBe(5_430)
    expect(
      estimateCostUsd('openai/claude/claude-sonnet-5-5', usage),
    ).toBeCloseTo(0.0075146, 10)
  })

  test('prices fully cached inputs at their cache rates only', () => {
    expect(
      estimateCostUsd('claude-sonnet-5-5', {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 0,
      }),
    ).toBeCloseTo(0.1, 10)
    expect(
      estimateCostUsd('claude-sonnet-5-5', {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 1_000_000,
      }),
    ).toBeCloseTo(2.5, 10)
  })

  test('leaves contradictory usage unpriced while preserving provider costs', () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 1,
      cacheReadTokens: 80,
      cacheWriteTokens: 30,
    }
    expect(estimateCostUsd('claude-sonnet-5-5', usage)).toBeNull()
    expect(estimateCostUsd('claude-sonnet-5-5', usage, 0.42)).toBe(0.42)
  })
})
