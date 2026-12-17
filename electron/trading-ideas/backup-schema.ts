import { z } from 'zod'
import {
  categories,
  evidenceStates,
  ideaNoteSchema,
  ideaUrl,
  topics,
} from '../../src/shared/trading-ideas'

export const timestamp = z.number().int().min(0).max(8_640_000_000_000_000)
export const identifier = z.string().min(1).max(2048)
export const contentSchema = z.object({
  title: z.string().min(1).max(240),
  author: z.string().max(120),
  url: ideaUrl,
  category: z.enum(categories),
  evidence: z.enum(evidenceStates),
  summary: z.string().max(6000),
  publication: z
    .object({ value: z.string().max(50), precision: z.enum(['time', 'day', 'month', 'year']) })
    .nullable(),
  eventDay: z.string().max(10).nullable(),
  topics: z.array(z.enum(topics)).max(topics.length),
  market: z.enum(['中国市场', '海外市场', '市场未注明']).nullable(),
  screening: z.enum(['国内研究', '迁移候选', '待筛选']).nullable(),
})
const json = (value: string): unknown => JSON.parse(value)
const aliases = z.array(identifier).max(50)
const decision = z.enum(['入选', '待判断', '排除'])
const mode = z.enum(['incremental', 'history'])
const textContent = z.string().transform(json).pipe(contentSchema)
const entry = z.object({
  id: z.uuid(),
  scope: z.string(),
  key: identifier,
  content: textContent,
  first_seen: timestamp,
  rank: z.number().int().min(0).max(10),
  version: z.number().int().nonnegative().nullable(),
  aliases: z.string().transform(json).pipe(aliases).default([]),
  mode: mode.nullish(),
  decision: decision.nullish(),
  strategy: z.union([z.literal(0), z.literal(1)]),
})
const scanUrl = z
  .string()
  .url()
  .max(2048)
  .regex(
    /^https:\/\/(?:www\.jisilu\.cn\/question\/\d+|ideas\.repec\.org\/(?:p\/[a-z0-9/_%-]+\.html|n\/nep-[a-z]+\/\d{4}-\d{2}-\d{2}\.html))$/iu,
  )
export const backupScan = z
  .object({
    start: timestamp,
    end: timestamp,
    page: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    urls: z.array(scanUrl).max(10000).optional(),
    deferred: z.array(scanUrl).max(10000).optional(),
    gaps: z.number().int().nonnegative().optional(),
    repair: z.boolean().optional(),
  })
  .refine((task) => task.start < task.end)
export const repairSchema = z.object({ task: backupScan, retry: timestamp })
export const reportIndexSchema = z.array(scanUrl).max(15000)

export const rowSchemas = {
  entry,
  origin: z.object({ entry_id: z.uuid(), source: identifier, url: ideaUrl }),
  revision: z.object({ entry_id: z.uuid(), captured_at: timestamp, content: textContent }),
  annotation: z.object({
    entry_id: z.uuid(),
    account_id: z.uuid(),
    data: z.string().transform(json).pipe(ideaNoteSchema),
  }),
  evidence: z.object({
    entry_id: z.uuid(),
    account_id: z.uuid(),
    captured_at: timestamp,
    evidence: z.enum(evidenceStates).nullable(),
  }),
  candidate: z.object({
    source: identifier,
    key: identifier,
    content: z
      .string()
      .transform(json)
      .pipe(
        contentSchema.extend({
          key: identifier,
          sourceVersion: z.number().int().nonnegative().optional(),
          aliases: aliases.optional(),
        }),
      ),
    found_at: timestamp,
    rank: z.number().int().min(0).max(10),
    rule: z.number().int().nonnegative(),
    decision: z.enum(['入选', '待判断', '排除']),
  }),
  coverage: z
    .object({
      source: identifier,
      start: timestamp,
      end: timestamp,
      checked: timestamp,
      gaps: z.number().int().nonnegative(),
      version: z.number().int().positive().default(1),
    })
    .refine((row) => row.start < row.end),
  setting: z.object({ key: identifier, value: z.string().max(2_000_000) }),
  run: z.object({
    id: identifier,
    label: identifier,
    outcome: z.enum(['未运行', '有新增', '无新增', '失败']),
    attemptedAt: timestamp,
    lastSuccess: timestamp.nullable(),
    added: z.number().int().nonnegative(),
    details: z.string().max(4000),
    mode: z.enum(['incremental', 'history']).optional(),
    updated: z.number().int().nonnegative().optional(),
    discovered: z.number().int().nonnegative().optional(),
    excluded: z.number().int().nonnegative().optional(),
    existing: z.number().int().nonnegative().optional(),
  }),
}
