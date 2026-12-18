import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { IdeaArchive } from '../electron/trading-ideas/archive'
import { coveredThrough, scanSource } from '../electron/trading-ideas/collection'
import { readAccountBackup, writeAccountBackup } from '../electron/trading-ideas/account-backup'
import { manualContent } from '../electron/trading-ideas/content'
import { parseArxivPage, type Collector } from '../electron/trading-ideas/sources'
import { emptyWorkspace, type WorkspaceExport } from '../src/shared/model'
import { emptyIdeaNote } from '../src/shared/trading-ideas'

const directories: string[] = []
const date = Date.parse('2026-12-15T00:00:00Z')
const DAY = 86400000
const paper = manualContent({
  url: 'https://arxiv.org/abs/2601.12345v1',
  title: 'ETF portfolio optimization',
  author: 'Example',
  category: '论文',
  evidence: '研究摘要',
  summary: 'Portfolio optimization across equity indices.',
  publishedDay: '2026-11-26',
  eventDay: '',
})
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'collection-test-'))
  directories.push(path)
  return path
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

it('commits a page with its cursor and finishes the same interval across a restart', async () => {
  const directoryPath = directory()
  let archive = new IdeaArchive(directoryPath)
  let now = date
  const signal = new AbortController().signal
  const positions: number[] = []
  const source: Collector = {
    id: 'arxiv',
    label: 'arXiv',
    rank: 3,
    async scan(task) {
      positions.push(task.offset)
      return { items: [paper], next: task.offset ? undefined : { ...task, offset: 1 } }
    },
  }
  try {
    await scanSource(archive, source, now, date, false, signal, () => now)
    expect(archive.coverage('arxiv')).toEqual([])
    archive.close()
    archive = new IdeaArchive(directoryPath)
    now += 4000
    await scanSource(archive, source, now, date, false, signal, () => now)
    expect(positions).toEqual([0, 1])
    expect(archive.coverage('arxiv')).toMatchObject([{ end: date, gaps: 0 }])
    expect(archive.overview(randomUUID(), now).items).toHaveLength(1)
  } finally {
    archive.close()
  }
})

it('restores one account and merges shared entries and disjoint coverage without skipping a gap', async () => {
  const accountId = randomUUID()
  const otherAccount = randomUUID()
  const restoredId = randomUUID()
  const localAccount = randomUUID()
  const path = directory()
  const first = new IdeaArchive(path)
  const second = new IdeaArchive(directory())
  const backup = join(path, 'migration.aiow-backup')
  const descriptor: WorkspaceExport = {
    format: 'all-in-one-workspace',
    schemaVersion: 2,
    exportedAt: new Date(date).toISOString(),
    account: { name: '研究' },
    workspace: emptyWorkspace(accountId),
  }
  const status = {
    id: 'arxiv',
    label: 'arXiv',
    outcome: '有新增' as const,
    attemptedAt: date,
    lastSuccess: date,
    added: 0,
    details: '',
  }
  try {
    first.recordCollection([paper], status, 3, false, () =>
      first.cover('arxiv', date - 10 * DAY, date - 5 * DAY, date, 0),
    )
    const original = first.overview(accountId, date).items[0]
    first.saveNote(
      accountId,
      original.id,
      { ...emptyIdeaNote, note: '从旧电脑导入', pending: true },
      date,
    )
    first.saveNote(otherAccount, original.id, { ...emptyIdeaNote, note: '不能随账号打包' }, date)
    first.set('collection:initial:arxiv', String(date - 10 * DAY))
    first.set('collection:budget:arxiv:2026-12-15', '7')

    second.recordCollection(
      [{ ...paper, sourceVersion: 2, summary: 'New revision' }],
      status,
      3,
      false,
      () => second.cover('arxiv', date - 4 * DAY, date, date, 0),
    )
    const local = second.overview(localAccount, date).items[0]
    second.saveNote(localAccount, local.id, { ...emptyIdeaNote, note: '留在本地' }, date)
    second.set('collection:budget:arxiv:2026-12-15', '9')

    await writeAccountBackup(backup, path, descriptor, first)
    await readAccountBackup(backup, path, async (workspace, source) => {
      second.mergeAccountBackup(source, workspace.workspace.accountId, restoredId)
    })
    const restored = second.detail(restoredId, local.id)
    expect(restored?.summary).toBe('New revision')
    expect(restored?.personal.note).toBe('从旧电脑导入')
    expect(restored?.personal.pending).toBe(true)
    expect(second.detail(localAccount, local.id)?.personal.note).toBe('留在本地')
    expect(second.detail(otherAccount, local.id)?.personal.note).toBe('')
    expect(second.overview(restoredId, date).items).toHaveLength(1)
    expect(coveredThrough(second, 'arxiv', date - 10 * DAY)).toBe(date - 5 * DAY)
    expect(second.setting('collection:budget:arxiv:2026-12-15')).toBe('9')
    const invalid = join(path, 'broken.aiow-backup')
    writeFileSync(invalid, Buffer.from([0x1f, 0x8b, 0x01]))
    await expect(
      readAccountBackup(invalid, path, async () => {
        throw new Error('没有通过校验的文件不能导入')
      }),
    ).rejects.toThrow(/unexpected|unknown|incorrect/i)
  } finally {
    first.close()
    second.close()
  }
})

it('accepts arXiv Atom IDs with HTTP and rejects unexpected feed shapes', () => {
  const result = parseArxivPage(`<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">
    <opensearch:totalResults>1</opensearch:totalResults>
    <entry><id>http://arxiv.org/abs/2601.12345v2</id>
    <title>ETF portfolio construction</title><published>2026-01-01T00:00:00Z</published>
    <updated>2026-01-02T00:00:00Z</updated><summary>ETF equity portfolios</summary>
    </entry></feed>`)
  expect(result.total).toBe(1)
  expect(result.rows[0].item).toMatchObject({ sourceVersion: 2, key: 'arxiv:2601.12345' })
  expect(() => parseArxivPage('<html>service error</html>')).toThrow(/结果数量/)
})
