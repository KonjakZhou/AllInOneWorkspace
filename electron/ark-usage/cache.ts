import {
  arkUsageTtl,
  type ArkUsageQuery,
  type ArkUsageRange,
  type ArkUsageSnapshot,
  type ArkUsageState,
} from '../../src/shared/ark-usage'
import { summarizeArkUsage } from './chart'

export function findCoveringArkUsageSnapshot(
  states: ReadonlyMap<string, ArkUsageState>,
  range: ArkUsageRange,
  interval: ArkUsageQuery['interval'],
  now: number,
): ArkUsageSnapshot | undefined {
  let best: ArkUsageSnapshot | undefined
  for (const [key, { status, snapshot }] of states) {
    if (
      !key.endsWith(`:${interval}`) ||
      status !== 'ready' ||
      !snapshot?.points ||
      snapshot.start > range.start ||
      snapshot.end < range.end ||
      now - snapshot.updatedAt >= arkUsageTtl ||
      (best && snapshot.updatedAt <= best.updatedAt)
    )
      continue

    // The page reader has already validated the source; validate the clipped series too.
    const points = snapshot.points.filter(({ time }) => {
      const date = time.slice(0, 10)
      return date >= range.start && date <= range.end
    })
    const usage = summarizeArkUsage(points, range, interval)
    if (usage)
      best = { ...range, ...usage, currency: snapshot.currency, updatedAt: snapshot.updatedAt }
  }
  return best
}
