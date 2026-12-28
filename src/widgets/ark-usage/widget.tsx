import { useEffect, useRef, useState } from 'react'
import { ChartNoAxesColumn, ExternalLink, RotateCw } from 'lucide-react'
import { z } from 'zod'
import { WidgetScrollFooter } from '../../components/WidgetScrollFooter'
import { ChoicePicker } from '../../components/ChoicePicker'
import { defineWidget, type WidgetContext } from '../../sdk/types'
import {
  arkUsageKey,
  arkUsageMaxDays,
  arkUsagePeriod,
  arkUsageQuerySchema,
  arkUsageTtl,
  arkUsageVisibleRefreshAge,
  defaultArkUsageQuery,
  type ArkUsageCache,
  type ArkUsageFailure,
  type ArkUsageQuery,
} from '../../shared/ark-usage'
import { errorMessage } from '../../shared/model'
import { ArkUsageTrend } from './trend'
import './usage.css'

const failureMessages: Record<ArkUsageFailure, string> = {
  'page-load': '用量页面未加载完成',
  'page-route': '未到达方舟企业版用量页',
  'external-navigation': '方舟用量页跳转到了其他站点',
  forbidden: '当前方舟账号没有查看用量的权限',
  'page-reader': '用量页面读取失败',
  'total-label': '无法唯一识别总用量标签',
  timezone: '未识别到 UTC+8 时区',
  'date-range': '无法识别页面统计日期',
  'period-mismatch': '方舟页面日期与所选范围不一致',
  amount: '无法识别总用量金额或 USD 币种',
  settling: '用量尚未加载完成或仍在变化',
}

function ArkUsageCard({
  accountId,
  signal,
  config,
  updateConfig,
}: WidgetContext<ArkUsageQuery, null>) {
  const api = window.workspace.arkUsage
  const root = useRef<HTMLDivElement>(null)
  const [cache, setCache] = useState<ArkUsageCache>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)
  const { days, interval } = config
  const [daysInput, setDaysInput] = useState(String(days))
  const [daysError, setDaysError] = useState(false)
  useEffect(() => setDaysInput(String(days)), [days])
  const period = arkUsagePeriod(now, days)
  const key = arkUsageKey(config)
  const state = cache?.results[key]
  const snapshot = state?.snapshot
  const status = state?.status ?? cache?.defaultStatus
  const connected = cache?.defaultStatus === 'ready'
  const initializing = !cache || cache.initializing
  const reading = cache?.reading === key
  const wrongPeriod = !!snapshot && (snapshot.start !== period.start || snapshot.end !== period.end)
  const age = snapshot ? Math.max(0, now - snapshot.updatedAt) : 0
  const stale = !!snapshot && (status !== 'ready' || wrongPeriod || age >= arkUsageTtl)
  const backgroundProgress = reading && !!snapshot && age >= arkUsageVisibleRefreshAge
  const waitingToRetry = connected && !reading && !!cache?.retry && (!snapshot || stale)
  const retryMessage = cache?.retry?.limited
    ? '方舟请求受限，将自动重试'
    : '暂时无法读取，将自动重试'

  useEffect(() => {
    const query = { days, interval }
    let alive = true
    let visible = false
    let request = 0
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const update = async () => {
      const id = ++request
      try {
        const cached = await api.cache(accountId)
        if (alive && !signal.aborted && id === request) {
          setCache(cached)
          if (cached.defaultStatus === 'ready' && cached.retry) {
            clearTimeout(retryTimer)
            const delay = Math.max(0, cached.retry.until - Date.now())
            if (delay <= 2_147_483_647) retryTimer = setTimeout(tick, delay)
          }
        }
      } catch (err) {
        if (alive && !signal.aborted && id === request) setError(errorMessage(err))
      }
    }
    const prefetch = () => {
      void api.prefetch(accountId, query).catch((err) => {
        if (alive && !signal.aborted) setError(errorMessage(err))
      })
    }
    const tick = () => {
      if (!visible || document.visibilityState !== 'visible') return
      setNow(Date.now())
      prefetch()
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      if (visible) tick()
    })
    if (root.current) observer.observe(root.current)
    const off = api.onChanged(accountId, () => void update())
    const timer = setInterval(tick, 30_000)
    document.addEventListener('visibilitychange', tick)
    window.addEventListener('focus', tick)
    void update()
    prefetch()
    return () => {
      alive = false
      observer.disconnect()
      off()
      clearInterval(timer)
      clearTimeout(retryTimer)
      document.removeEventListener('visibilitychange', tick)
      window.removeEventListener('focus', tick)
    }
  }, [accountId, api, signal, days, interval])

  async function act(action: () => Promise<unknown>) {
    if (working) return
    setWorking(true)
    setError('')
    try {
      await action()
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err))
    } finally {
      if (!signal.aborted) setWorking(false)
    }
  }

  function selectQuery(next: ArkUsageQuery) {
    if (arkUsageKey(next) === key) return
    setError('')
    setNow(Date.now())
    updateConfig(next)
    // A user selection should not wait for the visibility observer or periodic refresh.
    void api.prefetch(accountId, next).catch((err) => {
      if (!signal.aborted) setError(errorMessage(err))
    })
  }

  function commitDays() {
    const value = Number(daysInput)
    const next = { ...config, days: value }
    const valid = /^\d+$/.test(daysInput) && arkUsageQuerySchema.safeParse(next).success
    setDaysError(!valid)
    setDaysInput(String(valid ? value : days))
    if (valid) selectQuery(next)
  }

  const canConnect = !snapshot && !initializing && !connected
  const range = snapshot ?? period
  const shortDate = (key: string) => key.slice(5).replace('-', '/')
  const failureNotice =
    status === 'limited'
      ? '请求受限，请稍后再试'
      : status === 'unavailable'
        ? snapshot
          ? '同步失败 · 显示上次用量'
          : '暂时无法读取用量'
        : status === 'reauth'
          ? '方舟登录已失效'
          : wrongPeriod
            ? '等待同步新周期'
            : ''
  const notice = error || (!snapshot && (reading || waitingToRetry) ? '' : failureNotice)

  return (
    <div className="ark-usage" ref={root} aria-busy={working}>
      <header className="ark-usage-heading">
        <h3>
          <ChartNoAxesColumn size={17} /> 方舟用量
        </h3>
        <div className="ark-usage-filters" role="group" aria-label="用量趋势筛选">
          <label className="button small ark-usage-days">
            近
            <input
              aria-label="统计天数"
              title={`输入 1–${arkUsageMaxDays} 的整数`}
              type="text"
              inputMode="numeric"
              value={daysInput}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setDaysError(false)
                setDaysInput(event.currentTarget.value)
              }}
              onBlur={commitDays}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.currentTarget.blur()
                } else if (event.key === 'Escape') {
                  setDaysError(false)
                  setDaysInput(String(days))
                }
              }}
            />
            天
          </label>
          <ChoicePicker
            compact
            label="时间粒度"
            minPanelWidth={88}
            value={interval}
            options={[
              { value: 'day', label: '日' },
              { value: 'hour', label: '小时' },
            ]}
            onChange={(interval) => selectQuery({ ...config, interval })}
          />
        </div>
      </header>
      <div className="ark-usage-summary" role="status">
        {snapshot ? (
          snapshot.amount === null ? (
            <span className="ark-usage-period">该日期范围的总用量暂不可用</span>
          ) : (
            <div className="ark-usage-value" aria-label="所示日期范围的总用量">
              <strong>{snapshot.amount}</strong>
              <span>{snapshot.currency}</span>
            </div>
          )
        ) : canConnect ? (
          <button
            type="button"
            className="button"
            disabled={working}
            onClick={() =>
              void act(async () => {
                await api.connect(accountId, config)
                if (!signal.aborted)
                  void api.prefetch(accountId, config).catch((err) => {
                    if (!signal.aborted) setError(errorMessage(err))
                  })
              })
            }
          >
            {working ? '正在连接…' : status === 'reauth' ? '重新连接方舟' : '连接方舟'}
          </button>
        ) : (
          <span className="ark-usage-period">
            {initializing
              ? '正在检查方舟登录…'
              : reading
                ? '正在读取…'
                : waitingToRetry
                  ? retryMessage
                  : '等待读取…'}
          </span>
        )}
        <div className="ark-usage-period" title={`${range.start} 至 ${range.end}（UTC+8）`}>
          {shortDate(range.start)}–{shortDate(range.end)} · UTC+8
        </div>
        {notice && <div className="ark-usage-period">{notice}</div>}
        {snapshot && waitingToRetry && <div className="ark-usage-period">{retryMessage}</div>}
        {daysError && <div className="ark-usage-period">请输入 1–{arkUsageMaxDays} 的整数</div>}
        {state?.failure && <div className="ark-usage-period">{failureMessages[state.failure]}</div>}
      </div>
      {snapshot &&
        (snapshot.points?.length ? (
          <ArkUsageTrend key={key} points={snapshot.points} interval={interval} />
        ) : (
          <p className="ark-usage-trend-empty">趋势暂不可用</p>
        ))}
      <WidgetScrollFooter updatedAt={snapshot?.updatedAt} stale={stale} fallback="UTC+8">
        <button
          type="button"
          className="quiet-button ark-usage-details"
          onClick={() => void act(() => api.openDetails())}
        >
          查看明细 <ExternalLink size={12} />
        </button>
        <button
          className="icon-button compact"
          type="button"
          aria-label="刷新方舟用量"
          title={backgroundProgress ? '正在更新方舟用量' : '刷新方舟用量'}
          disabled={working || waitingToRetry || (!snapshot && (!connected || reading))}
          onClick={() => void act(() => api.refresh(accountId, true, config))}
        >
          <RotateCw size={14} className={working || backgroundProgress ? 'spin' : ''} />
        </button>
      </WidgetScrollFooter>
    </div>
  )
}

export default defineWidget({
  type: 'ark.usage',
  name: '方舟用量',
  description: '查看方舟 Agent Plan 企业版的总用量和趋势。',
  version: 2,
  icon: 'usage',
  chrome: 'compact',
  accent: 'peach',
  defaultSize: { w: 3, h: 6 },
  minSize: { w: 3, h: 6 },
  defaultConfig: defaultArkUsageQuery,
  defaultData: null,
  configSchema: arkUsageQuerySchema,
  dataSchema: z.null(),
  migrate: () => ({ config: defaultArkUsageQuery, data: null }),
  Component: (context) => <ArkUsageCard key={context.accountId} {...context} />,
  refresh: async ({ accountId, config }) => {
    await window.workspace.arkUsage.refresh(accountId, true, config)
  },
})
