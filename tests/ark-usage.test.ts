import { expect, test } from 'vitest'
import {
  arkUsagePeriod,
  arkUsageQuerySchema,
  arkUsageTtl,
  type ArkUsageState,
} from '../src/shared/ark-usage'
import { retryAfter } from '../electron/ark-usage/page'
import { summarizeArkUsage } from '../electron/ark-usage/chart'
import { findCoveringArkUsageSnapshot } from '../electron/ark-usage/cache'

test('totals only a complete series for the actual inclusive date range', () => {
  const range = { start: '2026-12-31', end: '2027-01-02' }
  const points = [
    { time: '2026-12-31-00', amount: 0.144 },
    { time: '2027-01-01-00', amount: 0.144 },
    { time: '2027-01-02-00', amount: 0.144 },
  ]
  expect(summarizeArkUsage(points, range, 'day')?.amount).toBe('0.43')
  expect(summarizeArkUsage(points.slice(1), range, 'day')).toBeUndefined()
  expect(summarizeArkUsage([points[0], points[0], points[2]], range, 'day')).toBeUndefined()
  expect(summarizeArkUsage(points, range, 'hour')).toBeUndefined()
  expect(
    summarizeArkUsage(
      points.map((point) => ({ ...point, amount: 0 })),
      range,
      'day',
    )?.amount,
  ).toBe('0.00')
})

test('the seven-day period rolls over at UTC+8 midnight, including across years', () => {
  expect(arkUsagePeriod(Date.parse('2026-12-31T15:59:59Z'))).toEqual({
    start: '2026-12-25',
    end: '2026-12-31',
  })
  expect(arkUsagePeriod(Date.parse('2026-12-31T16:00:00Z'))).toEqual({
    start: '2026-12-26',
    end: '2027-01-01',
  })
})

test('custom day counts are bounded inclusive integers ending on the current UTC+8 day', () => {
  for (const days of [1, 7, 12, 30, 31])
    expect(arkUsageQuerySchema.safeParse({ days, interval: 'hour' }).success).toBe(true)
  for (const days of [0, 1.5, 32, '12'])
    expect(arkUsageQuerySchema.safeParse({ days, interval: 'day' }).success).toBe(false)
  const now = Date.parse('2027-03-01T00:00:00Z')
  expect(arkUsagePeriod(now, 1)).toEqual({ start: '2027-03-01', end: '2027-03-01' })
  expect(arkUsagePeriod(now, 31)).toEqual({ start: '2027-01-30', end: '2027-03-01' })
})

test('rate limits honor seconds and HTTP dates, with a default cooldown', () => {
  const now = Date.parse('2026-12-31T16:00:00Z')
  expect(retryAfter('180', now)).toBe(now + 180_000)
  expect(retryAfter('Thu, 31 Dec 2026 16:05:00 GMT', now)).toBe(now + 300_000)
  expect(retryAfter(undefined, now)).toBe(now + 60_000)
})

test('reuses a complete same-granularity coverage without changing its age', () => {
  const now = Date.parse('2027-01-01T01:00:00Z')
  const oldRange = { start: '2026-12-30', end: '2027-01-01' }
  const range = arkUsagePeriod(now, 2)
  const snapshot = {
    ...oldRange,
    amount: '7.29',
    currency: 'USD' as const,
    updatedAt: now - 5_000,
    points: [
      { time: '2026-12-30-00', amount: 7 },
      { time: '2026-12-31-00', amount: 0.144 },
      { time: '2027-01-01-00', amount: 0.144 },
    ],
  }
  const cache = new Map<string, ArkUsageState>([
    ['3:day', { status: 'ready', snapshot }],
    [
      '4:day',
      {
        status: 'ready',
        snapshot: {
          ...snapshot,
          start: '2026-12-29',
          updatedAt: now,
          points: [snapshot.points[1], snapshot.points[1]],
        },
      },
    ],
  ])
  expect(findCoveringArkUsageSnapshot(cache, range, 'day', now)).toEqual({
    ...snapshot,
    ...range,
    amount: '0.29',
    points: snapshot.points.slice(1),
  })
  expect(findCoveringArkUsageSnapshot(cache, range, 'hour', now)).toBeUndefined()
  expect(
    findCoveringArkUsageSnapshot(cache, range, 'day', snapshot.updatedAt + arkUsageTtl),
  ).toBeUndefined()
  expect(
    findCoveringArkUsageSnapshot(cache, { ...range, end: '2027-01-02' }, 'day', now),
  ).toBeUndefined()
})
