import {
  app,
  BrowserWindow,
  session,
  type OnCompletedListenerDetails,
  type Session,
} from 'electron'
import { setImmediate as yieldToRequests, setTimeout as sleep } from 'node:timers/promises'
import {
  arkUsageKey,
  arkUsageMaxDays,
  arkUsagePeriod,
  arkUsageTtl,
  arkUsageUrl,
  type ArkUsageFailure,
  type ArkUsageCache,
  type ArkUsageQuery,
  type ArkUsageState,
} from '../../src/shared/ark-usage'
import { readArkUsagePage, retryAfter } from './page'
import { readArkUsageChart, summarizeArkUsage } from './chart'
import { findCoveringArkUsageSnapshot } from './cache'

const origin = new URL(arkUsageUrl).origin
const readScript = '(' + readArkUsagePage.toString() + ')()'
const chartScript = '(' + readArkUsageChart.toString() + ')'
const closeReadTimeout = 10_000

type PageResult = ReturnType<typeof readArkUsagePage>
type Connection = {
  account: string
  states: Map<string, ArkUsageState>
  startupChecked: boolean
  window?: BrowserWindow
  pending?: { key: string; job: Promise<ArkUsageState> }
  prefetch?: {
    preferred: string
    queries: Map<string, ArkUsageQuery>
    job: Promise<void>
  }
}

function arkSession(account: string) {
  const prefix = app.isPackaged && process.platform === 'darwin' ? 'persist:' : ''
  return session.fromPartition(prefix + 'ark-usage-' + account, { cache: false })
}

function targetPage(url: string) {
  const page = URL.parse(url)
  return (
    page?.origin === origin &&
    page.pathname.replace(/\/$/, '') === '/subscription/agent-plan-enterprise' &&
    (!page.searchParams.has('tab') || page.searchParams.get('tab') === 'usageDetail')
  )
}

export class ArkUsageService {
  private active?: Connection
  private connected = new Set<string>()
  private cooldowns = new Map<string, { until: number; limited: boolean }>()
  private configured = new WeakSet<Session>()
  private responses = new Map<number, (details: OnCompletedListenerDetails) => void>()

  constructor(private changed: (account: string) => void) {}

  activate(account?: string) {
    if (this.active?.account === account) return
    const previous = this.active
    this.active = account
      ? {
          account,
          states: new Map(),
          startupChecked: this.connected.has(account),
        }
      : undefined
    if (previous?.window && !previous.window.isDestroyed()) previous.window.destroy()
  }

  private connection(account: string) {
    if (!this.active || this.active.account !== account) throw new Error('此工作区账号未激活')
    return this.active
  }

  private stateFor(connection: Connection, key: string): ArkUsageState {
    return (
      connection.states.get(key) ?? {
        status: this.connected.has(connection.account) ? 'ready' : 'disconnected',
        snapshot: null,
      }
    )
  }

  state(account: string, query: ArkUsageQuery) {
    return this.stateFor(this.connection(account), arkUsageKey(query))
  }

  private readCached(connection: Connection, query: ArkUsageQuery, now: number) {
    const key = arkUsageKey(query)
    const state = this.stateFor(connection, key)
    const { snapshot, status } = state
    const period = arkUsagePeriod(now, query.days)
    const freshExact =
      status === 'ready' &&
      snapshot?.start === period.start &&
      snapshot.end === period.end &&
      now - snapshot.updatedAt < arkUsageTtl
    if (freshExact && snapshot?.points) return state
    const covered = findCoveringArkUsageSnapshot(connection.states, period, query.interval, now)
    if (!covered) return freshExact ? state : undefined

    const reused: ArkUsageState = { status: 'ready', snapshot: covered }
    connection.states.set(key, reused)
    this.changed(connection.account)
    return reused
  }

  cache(account: string): ArkUsageCache {
    const connection = this.connection(account)
    const retry = this.cooldowns.get(account)
    return {
      // Query validation bounds this account-local cache to two entries per allowed day count.
      results: Object.fromEntries(connection.states),
      defaultStatus: this.connected.has(account) ? 'ready' : 'disconnected',
      initializing: !connection.startupChecked,
      reading: connection.pending?.key ?? null,
      retry: retry && retry.until > Date.now() ? retry : null,
    }
  }

  async prefetch(account: string, preferred: ArkUsageQuery) {
    const connection = this.connection(account)
    const key = arkUsageKey(preferred)
    if (!connection.startupChecked) {
      // A hidden read can restore the persistent session. Only explicit connect may show login.
      await (connection.pending?.job ??
        this.run(connection, preferred, async () => {
          try {
            const state = await this.read(connection, preferred)
            if (this.active === connection && state.status === 'reauth') {
              const disconnected: ArkUsageState = { status: 'disconnected', snapshot: null }
              connection.states.set(key, disconnected)
              return disconnected
            }
            return state
          } finally {
            connection.startupChecked = true
          }
        }))
    }
    if (this.active !== connection || !this.connected.has(account)) return
    // Serve a selected range from memory even while another range is being fetched.
    this.readCached(connection, preferred, Date.now())
    const other: ArkUsageQuery = {
      ...preferred,
      interval: preferred.interval === 'day' ? 'hour' : 'day',
    }
    const enqueue = (queries: Map<string, ArkUsageQuery>) => {
      queries.set(key, preferred)
      queries.set(arkUsageKey(other), other)
    }
    if (connection.prefetch) {
      connection.prefetch.preferred = key
      enqueue(connection.prefetch.queries)
      return connection.prefetch.job
    }
    const queries = new Map<string, ArkUsageQuery>()
    enqueue(queries)
    const queue: NonNullable<Connection['prefetch']> = {
      preferred: key,
      queries,
      job: yieldToRequests()
        .then(async () => {
          const processed = new Set<string>()
          while (this.active === connection && this.connected.has(account)) {
            const next = !processed.has(queue.preferred)
              ? queue.preferred
              : Array.from(queries.keys()).find((key) => !processed.has(key))
            if (next === undefined) break
            const query = queries.get(next)!
            processed.add(next)
            await this.refresh(account, query, false)
            await yieldToRequests()
          }
        })
        .finally(() => {
          connection.prefetch = undefined
        }),
    }
    connection.prefetch = queue
    return queue.job
  }

  refresh(
    account: string,
    query: ArkUsageQuery,
    force: boolean,
  ): ArkUsageState | Promise<ArkUsageState> {
    const connection = this.connection(account)
    const key = arkUsageKey(query)
    const state = this.stateFor(connection, key)
    if (connection.pending?.key === key) return connection.pending.job
    if (!this.connected.has(account)) return state
    const now = Date.now()
    if (!force) {
      const cached = this.readCached(connection, query, now)
      if (cached) return cached
    }
    if (now < (this.cooldowns.get(account)?.until ?? 0)) return state
    if (connection.pending)
      return connection.pending.job.then(() =>
        this.active === connection ? this.refresh(account, query, force) : state,
      )
    return this.run(connection, query)
  }

  async connect(account: string, query: ArkUsageQuery, parent: BrowserWindow): Promise<void> {
    const connection = this.connection(account)
    const key = arkUsageKey(query)
    if (connection.pending) {
      if (connection.window?.isVisible()) connection.window.focus()
      const pending = connection.pending
      await pending.job
      if (pending.key !== key && this.active === connection && !parent.isDestroyed())
        await this.connect(account, query, parent)
      return
    }
    if (this.stateFor(connection, key).status === 'ready' && this.connected.has(account)) {
      await this.refresh(account, query, false)
      return
    }
    if (
      (this.cooldowns.get(account)?.until ?? 0) > Date.now() &&
      this.cooldowns.get(account)?.limited
    )
      throw new Error('方舟请求受限，请稍后再试')
    connection.startupChecked = true
    await this.run(connection, query, async () => {
      const state = await this.read(connection, query)
      if (
        (state.status === 'reauth' || state.failure === 'external-navigation') &&
        this.active === connection &&
        !parent.isDestroyed()
      )
        return this.read(connection, query, parent)
      return state
    })
  }

  async removeAccount(account: string) {
    if (this.active?.account === account) this.activate()
    this.connected.delete(account)
    this.cooldowns.delete(account)
    const partition = arkSession(account)
    await partition.clearData()
    await partition.cookies.flushStore()
  }

  private run(
    connection: Connection,
    query: ArkUsageQuery,
    read = () => this.read(connection, query),
  ) {
    const job = read().finally(() => {
      connection.pending = undefined
      if (this.active === connection) this.changed(connection.account)
    })
    connection.pending = { key: arkUsageKey(query), job }
    this.changed(connection.account)
    return job
  }

  private async read(
    connection: Connection,
    query: ArkUsageQuery,
    parent?: BrowserWindow,
  ): Promise<ArkUsageState> {
    const { account } = connection
    const key = arkUsageKey(query)
    const partition = arkSession(account)
    if (!this.configured.has(partition)) {
      partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      partition.setPermissionCheckHandler(() => false)
      partition.on('will-download', (event) => event.preventDefault())
      partition.webRequest.onCompleted({ urls: [origin + '/*'] }, (details) => {
        if (details.webContentsId != null) this.responses.get(details.webContentsId)?.(details)
      })
      this.configured.add(partition)
    }
    const view = new BrowserWindow({
      parent,
      width: 1100,
      height: 760,
      title: '方舟用量',
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })
    connection.window = view
    const contents = view.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    let status: ArkUsageState['status'] = 'unavailable'
    let stopped = false
    let throttledUntil = 0
    let failure: ArkUsageFailure = 'page-load'
    const guard = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
      const destination = URL.parse(event.url)
      if (destination?.protocol === 'https:' && (parent || destination.origin === origin)) return
      event.preventDefault()
      if (!event.isMainFrame) return
      failure = destination?.protocol === 'https:' ? 'external-navigation' : 'page-route'
      stopped = true
    }
    contents.on('will-navigate', guard)
    contents.on('will-redirect', guard)
    const contentsId = contents.id
    this.responses.set(contentsId, (details) => {
      if (details.statusCode === 429) {
        const header = Object.entries(details.responseHeaders ?? {}).find(
          ([key]) => key.toLowerCase() === 'retry-after',
        )
        throttledUntil = retryAfter(header?.[1][0], Date.now())
        stopped = true
      } else if (details.resourceType === 'mainFrame' && [401, 403].includes(details.statusCode)) {
        if (details.statusCode === 401) {
          if (parent) return
          status = 'reauth'
        } else {
          failure = 'forbidden'
        }
        stopped = true
      }
    })
    let closed = false
    let loadFailed = false
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) loadFailed = true
    })
    let deadline = Date.now() + (parent ? 5 * 60_000 : 25_000)
    let hiddenAfterClose = false
    view.on('close', (event) => {
      if (!parent || URL.parse(contents.getURL())?.origin !== origin) return
      // The usage page may already have rendered while the reader is still confirming its data.
      event.preventDefault()
      hiddenAfterClose = true
      deadline = Math.min(deadline, Date.now() + closeReadTimeout)
      view.hide()
    })
    view.once('closed', () => {
      closed = true
    })
    if (parent) view.show()
    void view.loadURL(arkUsageUrl).catch(() => {
      if (!parent) stopped = true
    })
    let candidate = ''
    let candidateSince = 0
    let lastAdjustment = 0
    try {
      while (!stopped && !closed && this.active === connection && Date.now() < deadline) {
        if (targetPage(contents.getURL()) && !contents.isLoadingMainFrame()) {
          const result: PageResult = await contents
            .executeJavaScriptInIsolatedWorld(1001, [{ code: readScript }])
            .catch(() => ({ reason: 'page-reader' as const }))
          if (stopped || closed || this.active !== connection) break
          const now = Date.now()
          const period = arkUsagePeriod(now, query.days)
          const hasSummary = 'amount' in result
          const matches = hasSummary && result.start === period.start && result.end === period.end
          const canAdjust = now - lastAdjustment >= 1250
          let raw: unknown
          if (hasSummary || ('reason' in result && result.reason === 'date-range' && canAdjust)) {
            raw = await contents
              .executeJavaScript(
                `${chartScript}(${JSON.stringify(query)},${JSON.stringify(period)},${matches},${canAdjust},${arkUsageMaxDays * 24})`,
              )
              .catch(() => null)
            if (stopped || closed || this.active !== connection) break
            if (raw === 'adjusted' && canAdjust) lastAdjustment = now
          }
          if (hasSummary) {
            const usage = matches ? summarizeArkUsage(raw, period, query.interval) : undefined
            const summary = JSON.stringify({ period, usage })
            if (!matches) {
              failure = 'period-mismatch'
              candidate = ''
            } else if (candidate !== summary) {
              failure = 'settling'
              candidate = summary
              candidateSince = now
            } else if (now - candidateSince >= (usage ? 1500 : 4500)) {
              this.connected.add(account)
              this.cooldowns.delete(account)
              if (parent && partition.isPersistent())
                void partition.cookies.flushStore().catch(() => {})
              const state: ArkUsageState = {
                status: 'ready',
                snapshot: {
                  ...period,
                  currency: result.currency,
                  amount: usage?.amount ?? null,
                  points: usage?.points,
                  updatedAt: now,
                },
              }
              connection.states.set(key, state)
              return state
            }
          } else {
            candidate = ''
            if (result && 'reason' in result) failure = result.reason
            if (result && 'signIn' in result && (!parent || hiddenAfterClose)) {
              status = 'reauth'
              break
            }
          }
        } else {
          candidate = ''
          const url = URL.parse(contents.getURL())
          if (
            !parent &&
            url?.origin === origin &&
            /\/(?:sign-?in|log-?in)(?:\/|$)/i.test(url.pathname)
          ) {
            status = 'reauth'
            break
          }
          failure =
            loadFailed || !contents.getURL() || contents.isLoadingMainFrame()
              ? 'page-load'
              : 'page-route'
        }
        await sleep(500)
      }
      if (this.active === connection && !closed) {
        if (throttledUntil) status = 'limited'
        if (status === 'reauth') {
          this.connected.delete(account)
          connection.states.clear()
        }
        if (status === 'limited' || status === 'unavailable')
          this.cooldowns.set(account, {
            until: throttledUntil || Date.now() + 60_000,
            limited: status === 'limited',
          })
        connection.states.set(key, {
          status,
          snapshot: this.stateFor(connection, key).snapshot,
          ...(status === 'unavailable' ? { failure } : {}),
        })
      }
      return this.stateFor(connection, key)
    } finally {
      this.responses.delete(contentsId)
      if (!closed) view.destroy()
      connection.window = undefined
    }
  }
}
