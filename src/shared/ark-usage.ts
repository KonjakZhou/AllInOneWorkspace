import { z } from 'zod'

export const arkUsageUrl =
  'https://ark.byteintl.net/subscription/agent-plan-enterprise?tab=usageDetail'
export const arkUsageTtl = 15 * 60_000
export const arkUsageVisibleRefreshAge = 2 * 60 * 60_000

export const arkUsageMaxDays = 31
export const arkUsageQuerySchema = z.object({
  days: z.number().int().min(1).max(arkUsageMaxDays),
  interval: z.enum(['day', 'hour']),
})
export type ArkUsageQuery = z.infer<typeof arkUsageQuerySchema>
export const defaultArkUsageQuery: ArkUsageQuery = { days: 7, interval: 'day' }
export const arkUsageKey = ({ days, interval }: ArkUsageQuery) => `${days}:${interval}`

export function arkUsagePeriod(now = Date.now(), days: ArkUsageQuery['days'] = 7) {
  const day = 86_400_000
  const today = now + 8 * 3_600_000
  const key = (time: number) => new Date(time).toISOString().slice(0, 10)
  return { start: key(today - (days - 1) * day), end: key(today) }
}

export type ArkUsagePoint = { time: string; amount: number }
export type ArkUsageRange = ReturnType<typeof arkUsagePeriod>
export type ArkUsageSnapshot = ArkUsageRange & {
  amount: string | null
  currency: 'USD'
  updatedAt: number
  points?: ArkUsagePoint[]
}

export type ArkUsageFailure =
  | 'page-load'
  | 'page-route'
  | 'external-navigation'
  | 'forbidden'
  | 'page-reader'
  | 'total-label'
  | 'timezone'
  | 'date-range'
  | 'period-mismatch'
  | 'amount'
  | 'settling'

export interface ArkUsageState {
  snapshot: ArkUsageSnapshot | null
  status: 'disconnected' | 'ready' | 'reauth' | 'unavailable' | 'limited'
  failure?: ArkUsageFailure
}

export interface ArkUsageCache {
  results: Record<string, ArkUsageState>
  defaultStatus: 'ready' | 'disconnected'
  initializing: boolean
  reading: string | null
  retry: { until: number; limited: boolean } | null
}

export interface ArkUsageAPI {
  state(account: string, query?: ArkUsageQuery): Promise<ArkUsageState>
  cache(account: string): Promise<ArkUsageCache>
  prefetch(account: string, preferred: ArkUsageQuery): Promise<void>
  refresh(account: string, force?: boolean, query?: ArkUsageQuery): Promise<ArkUsageState>
  connect(account: string, query?: ArkUsageQuery): Promise<void>
  openDetails(): Promise<void>
  onChanged(account: string, callback: () => void): () => void
}
