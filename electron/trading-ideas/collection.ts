import { chinaDay, type IdeaStatus, type SourceStatus } from '../../src/shared/trading-ideas'
import type { IdeaArchive } from './archive'
import { SourceError, type Collector, type Scan } from './sources'

export const DAY = 86_400_000
export const HISTORY_LIMIT = 10
const DAY_START_OFFSET = 8 * 3_600_000
const RECENT = 7 * DAY
const HISTORY_WINDOW = 30 * DAY
const THROTTLE = 3000
const EARLIEST = Date.UTC(1990, 0, 1)

type Mode = 'incremental' | 'history'

function sourceGroup(id: string) {
  return id.startsWith('repec') ? 'repec' : id
}

function key(source: string, mode: Mode) {
  return 'collection:task:' + source + ':' + mode
}

function activeTask(archive: IdeaArchive, id: string, mode: Mode): Scan | undefined {
  const raw = archive.setting(key(id, mode))
  return raw ? (JSON.parse(raw) as Scan) : undefined
}

function numeric(archive: IdeaArchive, name: string) {
  return Number(archive.setting('collection:' + name) || 0)
}

function saveNumber(archive: IdeaArchive, name: string, value: number) {
  archive.set('collection:' + name, String(value))
}

export function coveredThrough(
  archive: IdeaArchive,
  id: string,
  initial: number,
  includeDetailsPending = false,
) {
  let end = initial
  for (const range of archive.coverage(id)) {
    if ((!includeDetailsPending && range.gaps) || range.end <= end) continue
    if (range.start > end) break
    end = range.end
  }
  return end
}

function readyRepair(archive: IdeaArchive, id: string, time: number) {
  for (const row of archive.settings('collection:repair:' + id + ':')) {
    const record = JSON.parse(row.value) as { task: Scan; retry: number }
    if (record.retry <= time) return { key: row.key, ...record }
  }
  return undefined
}

function requestedHistory(archive: IdeaArchive, id: string) {
  const row = archive.settings('collection:manual:' + id + ':')[0]
  return row ? (JSON.parse(row.value) as { start: number; end: number }) : undefined
}

export function scanWake(
  archive: IdeaArchive,
  source: Collector,
  time: number,
  slot: number,
  force = false,
) {
  const id = source.id
  const nextDay = Math.floor((time + DAY_START_OFFSET) / DAY) * DAY - DAY_START_OFFSET + DAY
  const budget = numeric(archive, 'budget:' + sourceGroup(id) + ':' + chinaDay(time))
  const incremental =
    force ||
    archive.setting(key(id, 'incremental')) ||
    !archive.setting('collection:slot:' + id) ||
    numeric(archive, 'slot:' + id) < slot
  const history =
    archive.setting('collection:history-paused') !== '1' &&
    budget < HISTORY_LIMIT &&
    (!archive.setting('collection:history-day:' + id) ||
      archive.setting('collection:history-day:' + id) !== chinaDay(time) ||
      readyRepair(archive, id, time) ||
      requestedHistory(archive, id))
  return Math.max(
    incremental || history ? time : Math.min(slot + DAY, nextDay),
    numeric(archive, 'host:' + sourceGroup(id)),
    numeric(archive, 'retry:' + id),
  )
}

function historyTask(archive: IdeaArchive, id: string, time: number): Scan {
  const requested = requestedHistory(archive, id)
  if (requested) return { ...requested, page: 2, offset: 0 }
  const ranges = archive.coverage(id)
  const frontier =
    numeric(archive, 'frontier:' + id) || numeric(archive, 'initial:' + id) || time - RECENT
  const turns = numeric(archive, 'history-turn:' + id)
  const revisit = ranges.reduce<(typeof ranges)[number] | undefined>(
    (oldest, range) => (!oldest || range.checked < oldest.checked ? range : oldest),
    undefined,
  )
  if (id === 'jisilu') {
    return { start: EARLIEST, end: time, page: 1, offset: 0 }
  }
  if (revisit && (turns % 2 === 1 || frontier <= EARLIEST))
    return { start: revisit.start, end: revisit.end, page: 2, offset: 0 }
  return { start: Math.max(EARLIEST, frontier - HISTORY_WINDOW), end: frontier, page: 2, offset: 0 }
}

export async function scanSource(
  archive: IdeaArchive,
  source: Collector,
  time: number,
  slot: number,
  force: boolean,
  signal: AbortSignal,
  now: () => number,
) {
  const id = source.id
  const group = sourceGroup(id)
  const day = chinaDay(time)
  if (scanWake(archive, source, time, slot, force) > time) return

  const budgetKey = 'budget:' + group + ':' + day
  const budget = numeric(archive, budgetKey)
  const existing = activeTask(archive, id, 'incremental')
  const repair = readyRepair(archive, id, time)
  const canHistory =
    archive.setting('collection:history-paused') !== '1' &&
    budget < HISTORY_LIMIT &&
    (archive.setting('collection:history-day:' + id) !== day ||
      repair ||
      requestedHistory(archive, id))
  const incremental = Boolean(
    existing ||
    force ||
    !archive.setting('collection:slot:' + id) ||
    numeric(archive, 'slot:' + id) < slot,
  )
  // Reserve one request per five successful discovery attempts for history when both queues are due.
  const steps = numeric(archive, 'steps:' + id)
  const mode = canHistory && (!incremental || steps % 5 === 4) ? 'history' : 'incremental'
  if (!incremental && mode === 'incremental') return
  const initial = numeric(archive, 'initial:' + id) || time - RECENT
  const covered = coveredThrough(archive, id, initial, true)
  const task =
    (mode === 'incremental' ? existing : (repair?.task ?? activeTask(archive, id, mode))) ??
    (mode === 'history'
      ? historyTask(archive, id, time)
      : {
          start: covered === initial ? initial : Math.min(covered, time) - RECENT,
          end: id === 'jisilu' ? time : Math.min(time, covered + RECENT),
          page: id === 'jisilu' ? 1 : 0,
          offset: 0,
        })
  const repairing = mode === 'history' ? repair : undefined
  const taskKey = repairing?.key ?? key(id, mode)
  const saveTask = (next: Scan | undefined, retry = 0) => {
    if (next) archive.set(taskKey, JSON.stringify(repairing ? { task: next, retry } : next))
    else archive.forget(taskKey)
  }
  const finish = (current: Scan, gaps: number) => {
    const deferred = current.deferred ?? []
    archive.cover(id, current.start, current.end, now(), gaps + deferred.length)
    if (deferred.length) {
      const repairKey = 'collection:repair:' + id + ':' + current.start + ':' + current.end
      archive.set(
        repairKey,
        JSON.stringify({
          task: {
            ...current,
            urls: [...new Set(deferred)],
            gaps,
            deferred: undefined,
            repair: true,
          },
          retry: now() + 15 * 60_000,
        }),
      )
    }
    if (repairing) return
    if (mode === 'history') {
      archive.forget('collection:manual:' + id + ':' + current.start + ':' + current.end)
      const frontier = numeric(archive, 'frontier:' + id) || initial
      if (id !== 'jisilu' && current.end === frontier)
        saveNumber(archive, 'frontier:' + id, current.start)
      saveNumber(archive, 'history-turn:' + id, numeric(archive, 'history-turn:' + id) + 1)
      archive.set('collection:history-day:' + id, day)
    } else if (current.end >= slot || id === 'jisilu' || deferred.length > 0) {
      saveNumber(archive, 'slot:' + id, slot)
    }
  }
  if (task.start >= task.end) return
  if (mode === 'history') saveNumber(archive, budgetKey, budget + 1)
  saveNumber(archive, 'initial:' + id, initial)
  saveNumber(archive, 'host:' + group, time + THROTTLE)
  saveTask(task)
  const previous = archive.lastSource(id)
  const status: SourceStatus = {
    id,
    label: source.label,
    mode,
    attemptedAt: time,
    lastSuccess: previous?.lastSuccess ?? null,
    outcome: '无新增',
    details: '',
    added: 0,
  }
  try {
    const rawIndex = archive.setting('collection:report-index:' + id)
    const index = rawIndex ? (JSON.parse(rawIndex) as string[]) : undefined
    const result = await source.scan!(task, signal, index)
    signal.throwIfAborted()
    status.attemptedAt = now()
    status.lastSuccess = now()
    status.details =
      result.details ||
      (!result.next && task.deferred?.length
        ? '部分详情等待重试'
        : !result.next && result.gaps
          ? '存在 ' + result.gaps + ' 条不可读取的回复'
          : result.next
            ? '已保存本批，仍有待处理分页或详情'
            : '已完成本轮检查')
    archive.recordCollection(result.items, status, source.rank, false, () => {
      saveNumber(archive, 'steps:' + id, steps + 1)
      saveNumber(archive, 'retry:' + id, 0)
      saveNumber(archive, 'failures:' + id, 0)
      if (result.oldestObserved) {
        const observed = numeric(archive, 'oldest-observed:' + id) || result.oldestObserved
        saveNumber(archive, 'oldest-observed:' + id, Math.min(observed, result.oldestObserved))
      }
      if (result.reportIndex)
        archive.set('collection:report-index:' + id, JSON.stringify(result.reportIndex))
      saveTask(result.next)
      if (!result.next) finish(task, result.gaps ?? task.gaps ?? 0)
    })
  } catch (error) {
    if (signal.aborted) return
    const failures = Math.min(8, numeric(archive, 'failures:' + id) + 1)
    const backoff = Math.min(DAY, 15 * 60_000 * 2 ** (failures - 1))
    const retry = error instanceof SourceError ? error.retryAfter : 0
    saveNumber(archive, 'failures:' + id, failures)
    saveNumber(archive, 'retry:' + id, now() + Math.max(backoff, retry))
    if (retry) saveNumber(archive, 'host:' + group, now() + retry)
    if (!retry && task.urls?.length) {
      const retryAt = now() + backoff
      archive.recordCollection(
        [],
        {
          ...status,
          attemptedAt: now(),
          outcome: '失败',
          details: '详情暂未读取，已保留重试记录',
        },
        source.rank,
        true,
        () => {
          if (repairing) saveTask(task, retryAt)
          else {
            const deferred = [...(task.deferred ?? []), task.urls![0]]
            const urls = task.urls!.slice(1)
            const next = urls.length
              ? { ...task, urls, deferred }
              : id === 'jisilu'
                ? { ...task, page: task.page + 1, urls: undefined, deferred }
                : undefined
            saveTask(next)
            if (!next) finish({ ...task, deferred }, task.gaps ?? 0)
          }
          saveNumber(archive, 'retry:' + id, 0)
        },
      )
      return
    }
    archive.recordFailure({
      ...status,
      attemptedAt: now(),
      outcome: '失败',
      lastSuccess: previous?.lastSuccess ?? null,
      details: error instanceof SourceError ? error.message : '读取失败，已保留续跑位置',
    })
  }
}

export function collectionProgress(
  archive: IdeaArchive,
  sources: Collector[],
  time: number,
): NonNullable<IdeaStatus['progress']> {
  return sources
    .filter((source) => source.scan)
    .map(({ id, label }) => {
      const initial = numeric(archive, 'initial:' + id)
      const ranges = archive.coverage(id)
      const covered = initial ? coveredThrough(archive, id, initial) : 0
      const latestCheck = ranges.reduce<(typeof ranges)[number] | undefined>(
        (latest, range) => (!latest || range.checked > latest.checked ? range : latest),
        undefined,
      )
      return {
        id,
        label,
        coveredTo: covered > initial ? covered : null,
        oldest:
          id === 'jisilu'
            ? numeric(archive, 'oldest-observed:' + id) || null
            : (ranges.find((range) => !range.gaps)?.start ?? null),
        pending: Boolean(
          activeTask(archive, id, 'incremental') ||
          activeTask(archive, id, 'history') ||
          archive.settings('collection:repair:' + id + ':').length ||
          requestedHistory(archive, id),
        ),
        gaps: latestCheck?.gaps ?? 0,
        historyRequests: numeric(archive, 'budget:' + sourceGroup(id) + ':' + chinaDay(time)),
        historyLimit: HISTORY_LIMIT,
      }
    })
}
