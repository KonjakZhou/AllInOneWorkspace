import { createHash } from 'node:crypto'
import { load } from 'cheerio'
import { type IdeaCategory, type EvidenceState } from '../../src/shared/trading-ideas'
import {
  canonicalKey,
  cleanText,
  doiAlias,
  inferTopics,
  PAPER_SUMMARY_LIMIT,
  publication,
  sourceUrl,
  type CollectedIdea,
} from './content'

import { IdeaSourceCache } from './source-cache'

const JISILU = 'https://www.jisilu.cn/topic/ETF'
const MAX_BODY = 2 * 1024 * 1024
const MAX_HEADLINE_ITEMS = 60
const chinaMarket =
  /A\s*股|沪深|科创板|创业板|中证|国证|上证|深证|国内ETF|中国股市|(?:Chinese|China(?:'s)?)\s+(?:A[- ]shares?|stock|equity|ETF|market)|\bCSI\s*(?:300|500|1000)\b/iu
const transferTopic =
  /\bETFs?\b|sector|industry|equity|stock|momentum|liquidity|factor|portfolio|market impact|equities|指数|行业|轮动|资金|因子|股票|ETF/iu
const rumour = /传闻|网传|市场传言|未经证实|匿名消息/u

export type Validators = { etag?: string; lastModified?: string }
export type SourceRead = {
  items: CollectedIdea[]
  validators?: Validators
  details?: string
  partial?: boolean
}
export type Collector = {
  id: string
  label: string
  rank: number
  validatorVersion?: number
  read?: (signal: AbortSignal, validators: Validators) => Promise<SourceRead>
  scan?: (task: Scan, signal: AbortSignal, indexedReports?: string[]) => Promise<ScanResult>
}

export class SourceError extends Error {
  constructor(
    message: string,
    readonly retryAfter = 0,
  ) {
    super(message)
  }
}

function backoff(value: string | null) {
  if (!value) return 0
  if (/^\d+$/u.test(value)) return Number(value) * 1000
  return Math.max(0, Date.parse(value) - Date.now()) || 0
}

async function requestText(
  request: typeof fetch,
  url: string,
  signal: AbortSignal,
  previous: Validators = {},
) {
  const headers: Record<string, string> = {
    'User-Agent': 'All-In-One-Workspace/1.0 (+https://github.com/KonjakZhou/AllInOneWorkspace)',
    Accept: 'application/rss+xml, application/xml, text/html, */*',
  }
  if (previous.etag) headers['If-None-Match'] = previous.etag
  if (previous.lastModified) headers['If-Modified-Since'] = previous.lastModified
  const result = await request(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  })
  if (result.status === 304) return { text: null, validators: previous }
  if (!result.ok || !result.body) {
    await result.body?.cancel().catch(() => undefined)
    throw new SourceError(
      '来源返回 HTTP ' + result.status,
      backoff(result.headers.get('Retry-After')),
    )
  }
  const reader = result.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BODY) throw new SourceError('来源响应超过大小限制')
      text += decoder.decode(part.value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return {
    text: text + decoder.decode(),
    validators: {
      etag: result.headers.get('ETag') || undefined,
      lastModified: result.headers.get('Last-Modified') || undefined,
    },
  }
}

function plainPaper(value: string) {
  const $ = load(value, {}, false)
  $('script, style').remove()
  return cleanText($.root().text(), PAPER_SUMMARY_LIMIT)
}

export function parsePaperSummary(html: string) {
  const $ = load(html)
  const abstract = ['#abstract-body', 'blockquote.abstract']
    .map((selector) =>
      $(selector)
        .first()
        .text()
        .replace(/^Abstract:\s*/iu, ''),
    )
    .concat($('meta[name="citation_abstract"]').attr('content') ?? '')
    .sort((left, right) => right.length - left.length)[0]
  return abstract ? cleanText(abstract, PAPER_SUMMARY_LIMIT) : ''
}

export async function fetchPaperSummary(
  url: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
) {
  const result = await requestText(request, url, signal)
  return parsePaperSummary(result.text ?? '')
}

function entry(
  url: string,
  title: string,
  author: string,
  category: IdeaCategory,
  evidence: EvidenceState,
  summary: string,
  published: string,
): CollectedIdea {
  return {
    key: canonicalKey(url),
    url,
    title: cleanText(title, 240),
    author: cleanText(author, 120),
    category,
    evidence,
    summary,
    publication: publication(published),
    eventDay: null,
    topics: inferTopics(title + ' ' + summary),
    market: null,
    screening: null,
  }
}

function forumTime(date: string) {
  const value = date.trim().match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/u)?.[0]
  return value ? value.replace(' ', 'T') + ':00+08:00' : ''
}

export function parseJisilu(text: string) {
  const $ = load(text)
  const links = $('#c_question_list h4 a[href*="/question/"]')
  if (!links.length) throw new SourceError('未找到集思录 ETF 话题列表')
  return links
    .toArray()
    .flatMap((node) => {
      const anchor = $(node)
      const url = sourceUrl(anchor.attr('href') ?? '', JISILU)
      if (
        !url ||
        new URL(url).hostname !== 'www.jisilu.cn' ||
        !/^\/question\/\d+$/u.test(new URL(url).pathname)
      )
        return []
      const activity = anchor.closest('.aw-item').find('.aw-text-color-999').text()
      return [
        {
          item: {
            ...entry(url, anchor.text(), '', '公开社区与开源', '作者观点', '', ''),
            sourceVersion: 0,
          },
          activity: Date.parse(forumTime(activity)) || 0,
        },
      ]
    })
    .sort((a, b) => b.activity - a.activity)
}

export function parseJisiluPost(text: string, fallback: CollectedIdea): CollectedIdea {
  const $ = load(text)
  const main = $('.aw-question-detail-title').first()
  const title = cleanText(main.find('h1').text(), 240)
  if (!title) throw new SourceError('集思录帖子正文暂不可读')
  const summary = cleanText(main.find('.aw-question-detail-txt').text(), 240)
  const time =
    main
      .find('.aw-question-detail-meta span')
      .toArray()
      .map((node) => $(node).text())
      .find((value) => value.includes('发表时间')) ?? ''
  const author = cleanText($('.aw-side-bar .aw-user-name').first().text(), 120)
  const isRumour = rumour.test(title)
  return {
    ...fallback,
    title,
    author,
    summary,
    sourceVersion: 1,
    publication: publication(forumTime(time)),
    topics: inferTopics(title + ' ' + summary),
    category: isRumour ? '未证实传闻' : '公开社区与开源',
    evidence: isRumour ? '未证实' : '作者观点',
  }
}

export function parsePapers(text: string, format: 'arxiv' | 'repec') {
  const $ = load(text, { xml: true })
  if (!$(format === 'arxiv' ? 'rss' : 'rdf\\:RDF').length)
    throw new SourceError('论文订阅格式已变更')
  return $(format === 'arxiv' ? 'item' : 'rss\\:item')
    .toArray()
    .flatMap((node) => {
      const item = $(node)
      const prefix = format === 'arxiv' ? '' : 'rss\\:'
      const url = sourceUrl(item.children(prefix + 'link').text())
      const title = item
        .children(prefix + 'title')
        .text()
        .trim()
      if (!url || !title) return []
      const description = item
        .children(prefix + 'description')
        .text()
        .replace(/^arXiv:[\s\S]*?Abstract:\s*/u, '')
      const summary = plainPaper(description)
      const original = format === 'arxiv' ? item.children('guid').text() : ''
      const version = original.match(/v(\d+)$/u)?.[1]
      const body = title + ' ' + description
      const local = chinaMarket.test(body)
      const transferable = !local && transferTopic.test(body) && inferTopics(body).length > 0
      const foreign =
        /U\.S\.|United States|Japan(?:ese)?|Korea(?:n)?|Europe(?:an)?|NASDAQ|S&P\s*500|NYSE|美股|日本股市/iu.test(
          body,
        )
      const date = item.children(format === 'arxiv' ? 'pubDate' : 'dc\\:date').text()
      return [
        {
          ...entry(
            url,
            title,
            item
              .children('dc\\:creator')
              .toArray()
              .map((node) => $(node).text())
              .join('、'),
            '论文',
            '研究摘要',
            summary,
            date,
          ),
          topics: inferTopics(body),
          market: local ? '中国市场' : foreign ? '海外市场' : '市场未注明',
          screening: local ? '国内研究' : transferable ? '迁移候选' : '待筛选',
          ...(version ? { sourceVersion: Number(version) } : {}),
        } satisfies CollectedIdea,
      ]
    })
    .slice(0, MAX_HEADLINE_ITEMS)
}

export type Scan = {
  start: number
  end: number
  page: number
  offset: number
  urls?: string[]
  expected?: number
  gaps?: number
  deferred?: string[]
  repair?: boolean
  head?: string
  verify?: boolean
  shifts?: number
  oldestObserved?: number
}

export type ScanResult = {
  items: CollectedIdea[]
  next?: Scan
  gaps?: number
  details?: string
  reportIndex?: string[]
  oldestObserved?: number
}

const arxivApi = 'https://export.arxiv.org/api/query'
const arxivPageSize = 50
const forumList = 'https://www.jisilu.cn/question/ajax/discuss/sort_type-new__topic_id-206__page-'

function arxivMinute(time: number) {
  return new Date(time).toISOString().slice(0, 16).replace(/\D/gu, '')
}

export function parseArxivPage(text: string) {
  const $ = load(text, { xml: true })
  const rawTotal = $('opensearch\\:totalResults').text()
  const total = Number(rawTotal)
  if (!$('feed').length || !/^\d+$/u.test(rawTotal) || !Number.isSafeInteger(total))
    throw new SourceError('arXiv 响应缺少有效的结果数量')
  const rows = $('feed > entry')
    .toArray()
    .map((node) => {
      const row = $(node)
      const id = row
        .children('id')
        .text()
        .match(/^https?:\/\/arxiv\.org\/abs\/(.+)v(\d+)$/u)
      const published = row.children('published').text()
      const updated = Date.parse(row.children('updated').text())
      const title = row.children('title').text().trim()
      if (!id || !title || !publication(published) || !Number.isFinite(updated))
        throw new SourceError('arXiv 返回了无法识别的论文记录')
      const url = sourceUrl('https://arxiv.org/abs/' + id[1])
      if (!url) throw new SourceError('arXiv 返回了无效的论文链接')
      const summary = plainPaper(row.children('summary').text())
      const doi = doiAlias(row.children('arxiv\\:doi').text())
      return {
        item: {
          ...classifyPaper(
            entry(
              url,
              title,
              row
                .children('author')
                .find('name')
                .map((_, author) => $(author).text())
                .get()
                .join('、'),
              '论文',
              '研究摘要',
              summary,
              published,
            ),
          ),
          sourceVersion: Number(id[2]),
          ...(doi ? { aliases: [doi] } : {}),
        },
        updated,
      }
    })
  return { total, rows }
}

function classifyPaper(item: CollectedIdea): CollectedIdea {
  const body = item.title + ' ' + item.summary
  const local = chinaMarket.test(body)
  const transferable = !local && transferTopic.test(body) && inferTopics(body).length > 0
  const foreign =
    /U\.S\.|United States|Japan(?:ese)?|Korea(?:n)?|Europe(?:an)?|NASDAQ|S&P\s*500|NYSE|美股|日本股市/iu.test(
      body,
    )
  return {
    ...item,
    market: local ? '中国市场' : foreign ? '海外市场' : '市场未注明',
    screening: local ? '国内研究' : transferable ? '迁移候选' : '待筛选',
  }
}

function reportUrls(html: string, directory: string) {
  const $ = load(html)
  const reports = $('a[href]')
    .map((_, element) => $(element).attr('href'))
    .get()
    .filter((href) => /^\d{4}-\d{2}-\d{2}\.html$/u.test(href ?? ''))
    .map((href) => new URL(href!, directory).href)
  if (!reports.length) throw new SourceError('无法识别 RePEc 报告目录')
  return [...new Set(reports)].sort().reverse()
}

function forumReplies(html: string, parent: CollectedIdea) {
  const $ = load(html)
  const rows = $('[id^=answer_list_]').toArray()
  const expected = Number(
    $('.aw-question-detail-box h2')
      .text()
      .match(/(\d+)\s*个回复/u)?.[1] ?? 0,
  )
  const items = rows.flatMap((node) => {
    const row = $(node)
    const id = row.attr('id')?.match(/^answer_list_(\d+)$/u)?.[1]
    const summary = cleanText(row.find('.markitup-box').first().text(), 2400)
    if (!id || !summary) return []
    const url = parent.url + '#answer_' + id
    return [
      {
        ...entry(
          url,
          parent.title + ' · 回复',
          row.find('.publisher .aw-user-name').first().text(),
          '公开社区与开源',
          '作者观点',
          summary,
          forumTime(row.find('.aw-dynamic-topic-meta .pull-left').first().text()),
        ),
        key: 'jisilu:answer:' + id,
      },
    ]
  })
  return { items, gaps: Math.max(0, expected - items.length) }
}

export function collectors(request: typeof fetch = fetch, cacheDirectory?: string): Collector[] {
  const cache = new IdeaSourceCache(cacheDirectory)
  async function read(url: string, signal: AbortSignal) {
    return cache.read(url, async () => (await requestText(request, url, signal)).text ?? '')
  }
  const arxiv: Collector = {
    id: 'arxiv',
    label: 'arXiv 量化金融',
    rank: 3,
    async scan(task, signal) {
      const revisions = task.page === 1
      const query = revisions
        ? 'cat:q-fin.*'
        : 'cat:q-fin.* AND submittedDate:[' +
          arxivMinute(task.start) +
          ' TO ' +
          arxivMinute(task.end) +
          ']'
      const params = new URLSearchParams({
        search_query: query,
        start: String(task.offset),
        max_results: String(arxivPageSize),
        sortBy: revisions ? 'lastUpdatedDate' : 'submittedDate',
        sortOrder: revisions ? 'descending' : 'ascending',
      })
      const { total, rows } = parseArxivPage(await read(arxivApi + '?' + params, signal))
      if (total > task.offset && !rows.length) throw new SourceError('arXiv 分页结果不完整')
      if (!revisions && task.expected !== undefined && task.expected !== total)
        return {
          items: [],
          next: { ...task, offset: 0, expected: total },
          details: '检索结果变化，重新核对区间',
        }
      const items = rows
        .filter(({ item, updated }) => {
          const time = revisions ? updated : Date.parse(item.publication!.value)
          return time >= task.start && time < task.end
        })
        .map(({ item }) => item)
      const exhausted =
        task.offset + rows.length >= total ||
        (revisions && rows.some(({ updated }) => updated < task.start))
      const next = !exhausted
        ? { ...task, offset: task.offset + rows.length, expected: total }
        : !revisions && task.page === 0
          ? { ...task, page: 1, offset: 0, expected: undefined }
          : undefined
      return { items, next }
    },
  }
  const repec = ['fmk', 'rmg', 'for', 'ecm', 'ets'].map((topic): Collector => {
    const directory = 'https://ideas.repec.org/n/nep-' + topic + '/'
    return {
      id: topic === 'fmk' ? 'repec' : 'repec-' + topic,
      label: 'RePEc NEP-' + topic.toUpperCase(),
      rank: 2,
      async scan(task, signal, indexedReports) {
        if (!task.urls) {
          const index = reportUrls(await read(directory, signal), directory)
          const previous = indexedReports?.length ? new Set(indexedReports) : undefined
          const reports = index.filter((url) => {
            const day = Date.parse(url.slice(-15, -5))
            const inRange = day < task.end && day + 86400000 > task.start
            return inRange || (task.page === 0 && previous && !previous.has(url) && day < task.end)
          })
          const reportIndex =
            task.page === 0
              ? [
                  ...new Set([
                    ...(indexedReports ?? []),
                    ...index.filter((url) => Date.parse(url.slice(-15, -5)) < task.end),
                  ]),
                ]
              : undefined
          return {
            items: [],
            reportIndex,
            next: reports.length ? { ...task, urls: reports } : undefined,
          }
        }
        const url = task.urls[0]
        if (url.startsWith(directory)) {
          const $ = load(await read(url, signal))
          const papers = $('li.list-group-item > a[href*="/p/"]')
            .map((_, node) => {
              const href = $(node).attr('href')
              return href && /^https:\/\/ideas\.repec\.org\/p\/[a-z0-9/_%-]+\.html$/iu.test(href)
                ? href
                : null
            })
            .get()
          if (!papers.length) throw new SourceError('无法识别 RePEc 报告论文列表')
          return { items: [], next: { ...task, urls: [...new Set(papers), ...task.urls.slice(1)] } }
        }
        const html = await read(url, signal)
        const $ = load(html)
        const title = $('h1').first().text().trim()
        const handle = $('meta[name="handle" i]').attr('content')
        if (!title || !handle) throw new SourceError('无法识别 RePEc 论文标识')
        const year =
          $('script[type="application/ld+json"]')
            .text()
            .match(/"datePublished"\s*:\s*"([^"]+)"/u)?.[1] ?? ''
        const item = classifyPaper(
          entry(
            url,
            title,
            $('meta[name="citation_author" i]')
              .map((_, node) => $(node).attr('content'))
              .get()
              .join('、'),
            '论文',
            '研究摘要',
            parsePaperSummary(html),
            year,
          ),
        )
        const doi = doiAlias($('meta[name="citation_doi" i]').attr('content') ?? '')
        if (doi) item.aliases = [doi]
        item.key = canonicalKey('https://d.repec.org/n?u=' + encodeURIComponent(handle))
        const urls = task.urls.slice(1)
        return { items: [item], next: urls.length ? { ...task, urls } : undefined }
      },
    }
  })
  const jisilu: Collector = {
    id: 'jisilu',
    label: '集思录 ETF 话题',
    rank: 1,
    async scan(task, signal) {
      if (!task.urls?.length) {
        const page = task.verify ? 1 : task.page
        const text = await read(forumList + page, signal)
        if (!text.trim()) {
          if (page === 1) throw new SourceError('集思录第一页为空，暂不能确认覆盖')
          return { items: [], next: { ...task, verify: true } }
        }
        const posts = parseJisilu('<div id="c_question_list">' + text + '</div>')
        if (!posts.length) throw new SourceError('集思录分页未返回可识别帖子')
        const fingerprint =
          page === 1
            ? createHash('sha256')
                .update(JSON.stringify(posts.map((post) => [post.item.url, post.activity])))
                .digest('hex')
            : undefined
        if (task.verify && fingerprint === task.head)
          return { items: [], gaps: task.gaps, oldestObserved: task.oldestObserved }
        if (task.verify && (task.shifts ?? 0) >= 2)
          return {
            items: [],
            gaps: (task.gaps ?? 0) + 1,
            details: '检查期间列表多次变化，已保留覆盖缺口',
          }
        const next = task.verify
          ? { ...task, page: 1, gaps: 0, shifts: (task.shifts ?? 0) + 1, verify: false }
          : task
        return {
          items: [],
          next: {
            ...next,
            head: fingerprint ?? task.head,
            urls: [...new Set(posts.map((post) => post.item.url))],
          },
        }
      }
      const url = task.urls[0]
      const html = await read(url, signal)
      const post = parseJisiluPost(html, entry(url, '', '', '公开社区与开源', '作者观点', '', ''))
      const { items, gaps } = forumReplies(html, post)
      const urls = task.urls.slice(1)
      const totalGaps = (task.gaps ?? 0) + gaps
      const dates = [post, ...items]
        .map((item) => Date.parse(item.publication?.value ?? ''))
        .filter(Number.isFinite)
      const oldest = Math.min(task.oldestObserved ?? Infinity, ...dates)
      const oldestObserved = Number.isFinite(oldest) ? oldest : undefined
      return {
        items: [post, ...items],
        gaps: totalGaps,
        oldestObserved,
        next:
          task.repair && !urls.length
            ? undefined
            : {
                ...task,
                page: urls.length ? task.page : task.page + 1,
                urls: urls.length ? urls : undefined,
                gaps: totalGaps,
                oldestObserved,
              },
      }
    },
  }
  return [jisilu, arxiv, ...repec]
}
