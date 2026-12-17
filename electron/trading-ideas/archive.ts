import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  chinaDay,
  IDEA_PAGE_SIZE,
  emptyIdeaNote,
  type Idea,
  type IdeaContent,
  type IdeaCardItem,
  type IdeaDetail,
  type IdeaNote,
  type IdeaOrigin,
  type IdeaQuery,
  type SourceStatus,
} from '../../src/shared/trading-ideas'
import {
  canonicalKey,
  publicationDay,
  paperSummaryUrl,
  isAbstractExtension,
  needsPaperSummary,
  type CollectedIdea,
} from './content'
import { backupScan, repairSchema, reportIndexSchema, rowSchemas, timestamp } from './backup-schema'
import { isStrategyIdea, paperDisposition, SCREENING_VERSION } from './strategy'

type ItemRow = {
  id: string
  content: string
  first_seen: number
  note?: string | null
  acquisition?: 'incremental' | 'history' | null
  decision?: '入选' | '待判断' | null
}
type StoredEntry = ItemRow & { rank: number; version: number | null; strategy: number }

const COVERAGE_VERSION = 1
const visibleEntries = "e.scope = ? OR (e.scope = '' AND e.strategy = 1)"

function idea(row: ItemRow): Idea {
  return {
    ...(JSON.parse(row.content) as IdeaContent),
    id: row.id,
    firstSeen: row.first_seen,
    acquisition: row.acquisition ?? undefined,
    decision: row.decision ?? undefined,
    personal: row.note ? (JSON.parse(row.note) as IdeaNote) : { ...emptyIdeaNote },
  }
}

export class IdeaArchive {
  private readonly db: DatabaseSync
  private readonly file: string

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.file = join(directory, 'archive.sqlite')
    this.db = new DatabaseSync(this.file)
    try {
      chmodSync(this.file, 0o600)
      this.db.exec(
        'PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;',
      )
      const { user_version: version } = this.db.prepare('PRAGMA user_version').get()!
      if (version === 1 || version === 2 || version === 3 || version === 4) this.backup()
      if (version === 0) this.createTables()
      if (version === 1) this.filterLegacyEntries()
      if (typeof version === 'number' && version >= 0 && version < 4) this.createCollectionTables()
      if (typeof version === 'number' && version < 5) this.upgradeCoverage()
      if (
        version !== 0 &&
        version !== 1 &&
        version !== 2 &&
        version !== 3 &&
        version !== 4 &&
        version !== 5
      )
        throw new Error('交易灵感资料库的版本不受支持')
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private createTables() {
    this.db.exec(`
      BEGIN;
      CREATE TABLE entries (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, key TEXT NOT NULL, content TEXT NOT NULL,
        first_seen INTEGER NOT NULL, collected_day TEXT NOT NULL, published_day TEXT,
        category TEXT NOT NULL, rank INTEGER NOT NULL, version INTEGER, strategy INTEGER NOT NULL,
        UNIQUE(scope, key)
      );
      CREATE INDEX entries_collected ON entries(scope, collected_day, first_seen);
      CREATE INDEX entries_published ON entries(scope, published_day, first_seen);
      CREATE TABLE origins (
        entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        source TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY(entry_id, source, url)
      );
      CREATE TABLE revisions (
        id INTEGER PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        captured_at INTEGER NOT NULL, content TEXT NOT NULL
      );
      CREATE TABLE annotations (
        account_id TEXT NOT NULL, entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        data TEXT NOT NULL, PRIMARY KEY(account_id, entry_id)
      );
      CREATE TABLE evidence_history (
        id INTEGER PRIMARY KEY, account_id TEXT NOT NULL,
        entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        captured_at INTEGER NOT NULL, evidence TEXT
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE source_runs (
        id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, attempted_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX source_run_time ON source_runs(source_id, id DESC);
      PRAGMA user_version = 2;
      COMMIT;
    `)
  }

  private createCollectionTables() {
    this.db.exec(`
      BEGIN;
      CREATE TABLE IF NOT EXISTS candidates (
        source TEXT NOT NULL, key TEXT NOT NULL, content TEXT NOT NULL, found_at INTEGER NOT NULL,
        rank INTEGER NOT NULL, rule INTEGER NOT NULL, decision TEXT NOT NULL,
        PRIMARY KEY(source, key)
      );
      CREATE INDEX IF NOT EXISTS candidates_rule ON candidates(rule, source, key);
      CREATE TABLE IF NOT EXISTS collection_coverage (
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, checked INTEGER NOT NULL,
        gaps INTEGER NOT NULL, PRIMARY KEY(source, start, end)
      );
      CREATE INDEX IF NOT EXISTS collection_coverage_checked ON collection_coverage(source, checked);
      CREATE TABLE IF NOT EXISTS idea_collection_meta (
        entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        decision TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idea_identity_aliases (
        alias TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idea_identity_entry ON idea_identity_aliases(entry_id);
      CREATE TABLE IF NOT EXISTS imported_backups (id TEXT PRIMARY KEY);
      PRAGMA user_version = 4;
      COMMIT;
    `)
  }

  private upgradeCoverage() {
    this.db.exec(`
      BEGIN;
      CREATE TABLE collection_coverage_versioned (
        source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, checked INTEGER NOT NULL,
        gaps INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(source, start, end, version)
      );
      INSERT INTO collection_coverage_versioned SELECT source, start, end, checked, gaps, 1 FROM collection_coverage;
      DROP TABLE collection_coverage;
      ALTER TABLE collection_coverage_versioned RENAME TO collection_coverage;
      CREATE INDEX collection_coverage_checked ON collection_coverage(source, version, checked);
      PRAGMA user_version = 5;
      COMMIT;
    `)
  }

  cover(
    source: string,
    start: number,
    end: number,
    checked: number,
    gaps: number,
    version = COVERAGE_VERSION,
  ) {
    this.db
      .prepare(
        `
      INSERT INTO collection_coverage VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, start, end, version) DO UPDATE SET checked = excluded.checked, gaps = excluded.gaps
      WHERE excluded.checked >= collection_coverage.checked
    `,
      )
      .run(source, start, end, checked, gaps, version)
  }

  coverage(source: string) {
    return this.db
      .prepare(
        'SELECT start, end, checked, gaps FROM collection_coverage WHERE source = ? AND version = ? ORDER BY start, end',
      )
      .all(source, COVERAGE_VERSION) as {
      start: number
      end: number
      checked: number
      gaps: number
    }[]
  }

  markCandidatesForRecheck() {
    this.db.prepare('UPDATE candidates SET rule = 0').run()
  }

  recheckCandidates(time: number, limit: number) {
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT * FROM candidates WHERE rule < ? LIMIT ?')
        .all(SCREENING_VERSION, limit)
      for (const row of rows) {
        const content = JSON.parse(row.content as string) as CollectedIdea
        const decision = paperDisposition(row.source as string, content)
        if (decision !== '排除') {
          const key = this.publicKey(content.key, content.aliases ?? [])
          const { id } = this.upsert(
            '',
            row.source as string,
            { ...content, key },
            time,
            row.rank as number,
          )
          this.bindAliases(id, [content.key, ...(content.aliases ?? [])])
          this.recordIdeaMeta(id, 'history', decision)
        }
        this.db
          .prepare('UPDATE candidates SET rule = ?, decision = ? WHERE source = ? AND key = ?')
          .run(SCREENING_VERSION, decision, row.source, row.key)
      }
      return rows.length
    })
  }

  private filterLegacyEntries() {
    this.transaction(() => {
      this.db.exec('ALTER TABLE entries ADD COLUMN strategy INTEGER NOT NULL DEFAULT 0')
      const read = this.db.prepare(
        "SELECT id, content FROM entries WHERE scope = '' ORDER BY id LIMIT 500",
      )
      const next = this.db.prepare(
        "SELECT id, content FROM entries WHERE scope = '' AND id > ? ORDER BY id LIMIT 500",
      )
      const update = this.db.prepare('UPDATE entries SET strategy = 1 WHERE id = ?')
      let batch = read.all()
      while (batch.length) {
        for (const row of batch) {
          if (isStrategyIdea(JSON.parse(row.content as string) as IdeaContent)) update.run(row.id!)
        }
        batch = next.all(batch.at(-1)!.id!)
      }
      this.db.exec('PRAGMA user_version = 2')
    })
  }

  private publicKey(primary: string, aliases: string[]) {
    if (this.db.prepare("SELECT 1 FROM entries WHERE scope = '' AND key = ?").get(primary))
      return primary
    for (const alias of [primary, ...aliases]) {
      const existing = this.db
        .prepare(
          `
        SELECT e.key FROM idea_identity_aliases a JOIN entries e ON e.id = a.entry_id WHERE a.alias = ?
      `,
        )
        .get(alias)?.key
      if (typeof existing === 'string') return existing
    }
    return primary
  }

  private bindAliases(id: string, aliases: string[]) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO idea_identity_aliases VALUES (?, ?)')
    for (const alias of aliases) insert.run(alias, id)
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  setting(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as
      string | undefined
  }

  settings(prefix: string) {
    return this.db
      .prepare('SELECT key, value FROM settings WHERE key GLOB ? AND value != ? ORDER BY key')
      .all(prefix + '*', '') as { key: string; value: string }[]
  }

  forget(key: string) {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key)
  }

  set(key: string, value: string) {
    this.db
      .prepare(
        'INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value)
  }

  sourceHistory(limit = 180) {
    return this.db
      .prepare('SELECT status FROM source_runs ORDER BY attempted_at DESC, id DESC LIMIT ?')
      .all(limit)
      .map((row) => JSON.parse(row.status as string) as SourceStatus)
  }

  lastSource(id: string): SourceStatus | undefined {
    const row = this.db
      .prepare(
        'SELECT status FROM source_runs WHERE source_id = ? ORDER BY attempted_at DESC, id DESC LIMIT 1',
      )
      .get(id)
    return row && (JSON.parse(row.status as string) as SourceStatus)
  }

  recordFailure(status: SourceStatus) {
    this.recordRun(status)
  }

  recordCollection(
    items: CollectedIdea[],
    status: SourceStatus,
    rank: number,
    partial = false,
    progress?: () => void,
  ) {
    return this.transaction(() => {
      let added = 0
      let excluded = 0
      let existing = 0
      let updated = 0
      for (const item of items) {
        const decision = progress
          ? paperDisposition(status.id, item)
          : isStrategyIdea(item)
            ? '入选'
            : '排除'
        if (progress) {
          const previous = this.db
            .prepare('SELECT content, rule FROM candidates WHERE source = ? AND key = ?')
            .get(status.id, item.key)
          const previousContent = previous?.content as string | undefined
          const content = JSON.stringify(item)
          if (
            previousContent &&
            ((JSON.parse(previousContent).sourceVersion ?? 0) > (item.sourceVersion ?? 0) ||
              (previousContent === content && previous?.rule === SCREENING_VERSION))
          ) {
            existing++
            continue
          }
          this.db
            .prepare(
              `
            INSERT INTO candidates VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(source, key) DO UPDATE SET content = excluded.content,
              rank = excluded.rank, rule = excluded.rule, decision = excluded.decision
          `,
            )
            .run(
              status.id,
              item.key,
              content,
              status.attemptedAt!,
              rank,
              SCREENING_VERSION,
              decision,
            )
        }
        if (decision === '排除') excluded++
        else {
          const aliases = item.aliases ?? []
          const key = this.publicKey(item.key, aliases)
          const saved = this.upsert('', status.label, { ...item, key }, status.attemptedAt!, rank)
          this.bindAliases(saved.id, [item.key, ...aliases])
          if (progress) this.recordIdeaMeta(saved.id, status.mode ?? 'incremental', decision)
          if (saved.added) added++
          else if (saved.updated) updated++
          else existing++
        }
      }
      progress?.()
      this.recordRun({
        ...status,
        added,
        ...(progress ? { discovered: items.length, excluded, existing, updated } : {}),
        outcome: partial ? '失败' : added > 0 ? '有新增' : '无新增',
      })
      return added
    })
  }

  private recordIdeaMeta(id: string, mode: 'incremental' | 'history', decision: string) {
    this.db
      .prepare(
        `
      INSERT INTO idea_collection_meta VALUES (?, ?, ?)
      ON CONFLICT(entry_id) DO UPDATE SET decision = excluded.decision
      WHERE excluded.decision = '入选'
    `,
      )
      .run(id, mode, decision)
  }

  private recordRun(status: SourceStatus) {
    this.db
      .prepare('INSERT INTO source_runs (source_id, attempted_at, status) VALUES (?, ?, ?)')
      .run(status.id, status.attemptedAt, JSON.stringify(status))
    this.db
      .prepare('DELETE FROM source_runs WHERE attempted_at < ?')
      .run(status.attemptedAt! - 90 * 86400000)
  }

  addManual(accountId: string, content: CollectedIdea, time: number) {
    return this.transaction(() => {
      const shared = this.db
        .prepare("SELECT id FROM entries WHERE scope = '' AND strategy = 1 AND key = ?")
        .get(canonicalKey(content.url))
      if (shared) {
        const id = shared.id as string
        if (content.summary) {
          const current = this.detail(accountId, id)!.personal
          const note = [current.note, content.summary].filter(Boolean).join('\n\n').slice(0, 4000)
          this.writeNote(accountId, id, { ...current, note }, time)
        }
        return id
      }
      return this.upsert(accountId, '手动收录', content, time, 0).id
    })
  }

  private upsert(
    scope: string,
    source: string,
    incoming: CollectedIdea,
    time: number,
    rank: number,
  ) {
    const { key, sourceVersion, aliases: _aliases, ...entry } = incoming
    const previous = this.db
      .prepare(
        'SELECT id, content, first_seen, rank, version, strategy FROM entries WHERE scope = ? AND key = ?',
      )
      .get(scope, key) as StoredEntry | undefined
    const id = previous?.id ?? randomUUID()
    let updated = false
    if (!previous) {
      this.db
        .prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)')
        .run(
          id,
          scope,
          key,
          JSON.stringify(entry),
          time,
          chinaDay(time),
          publicationDay(entry.publication),
          entry.category,
          rank,
          sourceVersion ?? null,
        )
    } else if (
      rank >= previous.rank &&
      (rank > previous.rank ||
        previous.version === null ||
        (sourceVersion ?? 0) >= previous.version)
    ) {
      const old = JSON.parse(previous.content) as IdeaContent
      const retainFirstPublication = previous.version !== null && rank === previous.rank
      const next = {
        ...entry,
        publication:
          (retainFirstPublication ? old.publication : entry.publication) ?? old.publication,
      }
      const samePaperVersion =
        old.category === '论文' &&
        entry.category === '论文' &&
        rank === previous.rank &&
        (sourceVersion ?? null) === previous.version
      if (samePaperVersion && isAbstractExtension(next.summary, old.summary))
        next.summary = old.summary
      const previousContent =
        samePaperVersion && isAbstractExtension(old.summary, next.summary)
          ? JSON.stringify({ ...old, summary: next.summary })
          : previous.content
      const changed = JSON.stringify(next) !== previousContent
      const advanced =
        sourceVersion !== undefined && previous.version !== null && sourceVersion > previous.version
      updated = changed || advanced
      if (updated) {
        this.db
          .prepare('INSERT INTO revisions (entry_id, captured_at, content) VALUES (?, ?, ?)')
          .run(id, time, previous.content)
      }
      this.db
        .prepare(
          'UPDATE entries SET content = ?, published_day = ?, category = ?, rank = ?, version = ?, strategy = 1 WHERE id = ?',
        )
        .run(
          JSON.stringify(next),
          publicationDay(next.publication),
          next.category,
          rank,
          sourceVersion ?? null,
          id,
        )
    }
    this.db.prepare('INSERT OR IGNORE INTO origins VALUES (?, ?, ?)').run(id, source, entry.url)
    return { id, added: !previous || previous.strategy === 0, updated }
  }

  overview(accountId: string, time: number) {
    const today = chinaDay(time)
    const items = this.db
      .prepare(
        `
      SELECT e.id, e.first_seen, json_extract(e.content, '$.title') AS title, e.category,
        json_extract(e.content, '$.publication') AS publication,
        json_extract(a.data, '$.priority') AS priority,
        meta.mode AS acquisition, meta.decision AS decision
      FROM entries e LEFT JOIN annotations a ON a.entry_id = e.id AND a.account_id = ?
      LEFT JOIN idea_collection_meta meta ON meta.entry_id = e.id
      WHERE ${visibleEntries}
      ORDER BY coalesce(e.published_day, e.collected_day) DESC,
        CASE WHEN e.published_day IS NOT NULL THEN json_extract(e.content, '$.publication.value') END DESC,
        e.first_seen DESC, e.id DESC
    `,
      )
      .all(accountId, accountId)
      .map((row): IdeaCardItem => ({
        id: row.id as string,
        title: row.title as string,
        category: row.category as IdeaCardItem['category'],
        publication: row.publication
          ? (JSON.parse(row.publication as string) as IdeaCardItem['publication'])
          : null,
        firstSeen: row.first_seen as number,
        acquisition: (row.acquisition ?? undefined) as IdeaCardItem['acquisition'],
        decision: (row.decision ?? undefined) as IdeaCardItem['decision'],
        priority: (row.priority ?? '未标记') as IdeaCardItem['priority'],
      }))
    return {
      today,
      count: items.filter((item) => chinaDay(item.firstSeen) === today).length,
      items,
    }
  }

  list(accountId: string, query: IdeaQuery) {
    const where = ['(' + visibleEntries + ')']
    const args: SQLInputValue[] = [accountId, accountId]
    if ((query.mode === 'published' || query.mode === 'collected') && query.day) {
      where.push(query.mode === 'published' ? 'e.published_day = ?' : 'e.collected_day = ?')
      args.push(query.day)
    }
    if (query.mode === 'pending') where.push("json_extract(a.data, '$.pending') = 1")
    if (query.category) {
      where.push('e.category = ?')
      args.push(query.category)
    }
    if (query.topic) {
      where.push("EXISTS (SELECT 1 FROM json_each(e.content, '$.topics') WHERE value = ?)")
      args.push(query.topic)
    }
    if (query.text) {
      where.push("instr(lower(e.content || coalesce(a.data, '')), lower(?)) > 0")
      args.push(query.text)
    }
    const order =
      query.mode === 'published'
        ? "e.published_day DESC, json_extract(e.content, '$.publication.value') DESC, e.first_seen DESC, e.id DESC"
        : 'e.first_seen DESC, e.published_day DESC, e.id DESC'
    const rows = this.db
      .prepare(
        `
      SELECT e.id, e.content, e.first_seen, a.data AS note, meta.mode AS acquisition, meta.decision FROM entries e
      LEFT JOIN annotations a ON a.entry_id = e.id AND a.account_id = ?
      LEFT JOIN idea_collection_meta meta ON meta.entry_id = e.id
      WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?
    `,
      )
      .all(...args, IDEA_PAGE_SIZE + 1, query.offset ?? 0) as ItemRow[]
    return { items: rows.slice(0, IDEA_PAGE_SIZE).map(idea), hasMore: rows.length > IDEA_PAGE_SIZE }
  }

  legacyPaper(id: string) {
    const row = this.db
      .prepare(
        "SELECT content, version FROM entries WHERE scope = '' AND strategy = 1 AND id = ? AND category = '论文'",
      )
      .get(id)
    if (!row) return null
    const content = JSON.parse(row.content as string) as IdeaContent
    const url = needsPaperSummary(content.summary)
      ? paperSummaryUrl(content.url, row.version as number | null)
      : null
    return url ? { url, summary: content.summary } : null
  }

  extendPaper(id: string, paper: { url: string; summary: string }, summary: string) {
    const current = this.legacyPaper(id)
    if (current?.url !== paper.url || current.summary !== paper.summary) return false
    if (!isAbstractExtension(paper.summary, summary)) return false
    this.db
      .prepare(
        "UPDATE entries SET content = json_set(content, '$.summary', ?) WHERE id = ? AND scope = ''",
      )
      .run(summary, id)
    return true
  }

  detail(accountId: string, id: string): IdeaDetail | null {
    const row = this.db
      .prepare(
        `
      SELECT e.id, e.content, e.first_seen, a.data AS note, meta.mode AS acquisition, meta.decision FROM entries e
      LEFT JOIN annotations a ON a.entry_id = e.id AND a.account_id = ?
      LEFT JOIN idea_collection_meta meta ON meta.entry_id = e.id
      WHERE (${visibleEntries}) AND e.id = ?
    `,
      )
      .get(accountId, accountId, id) as ItemRow | undefined
    if (!row) return null
    const item = idea(row)
    const origins = this.db
      .prepare('SELECT source, url FROM origins WHERE entry_id = ? ORDER BY url != ?, source, url')
      .all(id, item.url) as IdeaOrigin[]
    const revisions = this.db
      .prepare('SELECT captured_at, content FROM revisions WHERE entry_id = ? ORDER BY id DESC')
      .all(id)
      .map((old) => ({
        capturedAt: old.captured_at as number,
        content: JSON.parse(old.content as string) as IdeaContent,
      }))
    const evidenceHistory = this.db
      .prepare(
        `
      SELECT captured_at AS capturedAt, evidence FROM evidence_history
      WHERE account_id = ? AND entry_id = ? ORDER BY id DESC
    `,
      )
      .all(accountId, id) as IdeaDetail['evidenceHistory']
    const related = item.personal.group
      ? (this.db
          .prepare(
            `
      SELECT e.id, json_extract(e.content, '$.title') AS title, e.category
      FROM entries e JOIN annotations a ON a.entry_id = e.id
      WHERE a.account_id = ? AND json_extract(a.data, '$.group') = ? AND e.id != ? AND (${visibleEntries})
      ORDER BY e.first_seen DESC LIMIT 20
    `,
          )
          .all(accountId, item.personal.group, id, accountId) as IdeaDetail['related'])
      : []
    return { ...item, origins, revisions, evidenceHistory, related }
  }

  saveNote(accountId: string, id: string, note: IdeaNote, time: number) {
    if (
      !this.db
        .prepare(`SELECT e.id FROM entries e WHERE (${visibleEntries}) AND e.id = ?`)
        .get(accountId, id)
    )
      throw new Error('找不到该条目')
    this.transaction(() => this.writeNote(accountId, id, note, time))
  }

  private writeNote(accountId: string, id: string, note: IdeaNote, time: number) {
    const previous = this.db
      .prepare(
        "SELECT json_extract(data, '$.evidence') AS evidence FROM annotations WHERE account_id = ? AND entry_id = ?",
      )
      .get(accountId, id)
    if ((previous?.evidence ?? null) !== note.evidence)
      this.db
        .prepare(
          'INSERT INTO evidence_history (account_id, entry_id, captured_at, evidence) VALUES (?, ?, ?, ?)',
        )
        .run(accountId, id, time, note.evidence)
    this.db
      .prepare(
        `
      INSERT INTO annotations VALUES (?, ?, ?)
      ON CONFLICT(account_id, entry_id) DO UPDATE SET data = excluded.data
    `,
      )
      .run(accountId, id, JSON.stringify(note))
  }

  removeAccount(accountId: string) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM evidence_history WHERE account_id = ?').run(accountId)
      this.db.prepare('DELETE FROM annotations WHERE account_id = ?').run(accountId)
      this.db.prepare('DELETE FROM entries WHERE scope = ?').run(accountId)
    })
  }

  snapshot(path: string) {
    this.db.prepare('VACUUM INTO ?').run(path)
    chmodSync(path, 0o600)
    return new DatabaseSync(path, { readOnly: true })
  }

  *backupRecords(snapshot: DatabaseSync, accountId: string) {
    const scoped = "entry_id IN (SELECT id FROM entries WHERE scope IN ('', ?))"
    const queries: [string, string, string[]][] = [
      [
        'entry',
        `SELECT e.*, metadata.mode, metadata.decision,
        (SELECT json_group_array(alias) FROM idea_identity_aliases a WHERE a.entry_id = e.id) AS aliases
        FROM entries e LEFT JOIN idea_collection_meta metadata ON metadata.entry_id = e.id
        WHERE e.scope IN ('', ?) ORDER BY e.id`,
        [accountId],
      ],
      ['origin', 'SELECT * FROM origins WHERE ' + scoped, [accountId]],
      ['revision', 'SELECT * FROM revisions WHERE ' + scoped, [accountId]],
      [
        'annotation',
        'SELECT * FROM annotations WHERE account_id = ? AND ' + scoped,
        [accountId, accountId],
      ],
      [
        'evidence',
        'SELECT * FROM evidence_history WHERE account_id = ? AND ' + scoped,
        [accountId, accountId],
      ],
      ['candidate', 'SELECT * FROM candidates', []],
      ['coverage', 'SELECT * FROM collection_coverage', []],
      ['setting', "SELECT * FROM settings WHERE key = 'enabled' OR key LIKE 'collection:%'", []],
      ['run', 'SELECT status FROM source_runs ORDER BY attempted_at, id', []],
    ]
    for (const [type, sql, args] of queries) {
      for (const row of snapshot.prepare(sql).iterate(...args)) {
        yield { type, value: type === 'run' ? (JSON.parse(row.status as string) as unknown) : row }
      }
    }
  }

  hasImported(id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM imported_backups WHERE id = ?').get(id))
  }

  mergeAccountBackup(source: DatabaseSync, from: string, to: string) {
    if (this.hasImported(to)) return
    source.exec('CREATE TEMP TABLE entry_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)')
    const map = source.prepare('INSERT INTO entry_map VALUES (?, ?)')
    const lookup = source.prepare('SELECT new_id FROM entry_map WHERE old_id = ?')
    const read = <K extends keyof typeof rowSchemas>(type: K) =>
      source.prepare('SELECT value FROM records WHERE type = ?').iterate(type)
    const mapped = (id: string) => {
      const target = lookup.get(id)?.new_id
      if (typeof target !== 'string') throw new Error('备份引用了不存在的交易灵感条目')
      return target
    }

    this.transaction(() => {
      const existingLibrary = Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM settings WHERE key = 'enabled' UNION ALL SELECT 1 FROM entries WHERE scope = '' LIMIT 1",
          )
          .get(),
      )
      const find = this.db.prepare(
        'SELECT id, content, version, first_seen, rank, strategy FROM entries WHERE scope = ? AND key = ?',
      )
      const addRevision = this.db.prepare(`
        INSERT INTO revisions(entry_id, captured_at, content)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM revisions WHERE entry_id = ? AND content = ?)
      `)
      for (const record of read('entry')) {
        const row = rowSchemas.entry.parse(JSON.parse(record.value as string))
        if (row.scope && row.scope !== from) throw new Error('备份包含其他账号的私有条目')
        const scope = row.scope ? to : ''
        const canonical = canonicalKey(row.content.url)
        const key = scope ? canonical : this.publicKey(canonical, row.aliases)
        const current = find.get(scope, key)
        const id = current ? (current.id as string) : randomUUID()
        const first = Math.min(
          row.first_seen,
          (current?.first_seen as number | undefined) ?? row.first_seen,
        )
        const incoming = JSON.stringify(row.content)
        const local = current ? (JSON.parse(current.content as string) as IdeaContent) : null
        const localVersion = (current?.version as number | null | undefined) ?? 0
        const incomingVersion = row.version ?? 0
        const preferBackup =
          !current ||
          incomingVersion > localVersion ||
          (incomingVersion === localVersion &&
            ((row.rank > Number(current.rank) &&
              (!local?.summary || row.content.summary.length >= local.summary.length)) ||
              (row.content.category === '论文' &&
                row.content.summary.length > (local?.summary.length ?? 0))))
        const selected = preferBackup ? row.content : local!
        this.db
          .prepare(
            `
          INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET content = excluded.content, first_seen = excluded.first_seen,
            collected_day = excluded.collected_day, published_day = excluded.published_day,
            category = excluded.category, rank = excluded.rank, version = excluded.version,
            strategy = excluded.strategy
        `,
          )
          .run(
            id,
            scope,
            key,
            JSON.stringify(selected),
            first,
            chinaDay(first),
            publicationDay(selected.publication),
            selected.category,
            preferBackup ? row.rank : current!.rank,
            preferBackup ? row.version : current!.version,
            Math.max(row.strategy, Number(current?.strategy ?? 0)),
          )
        if (current && current.content !== incoming) {
          const revision = preferBackup ? (current.content as string) : incoming
          addRevision.run(id, row.first_seen, revision, id, revision)
        }
        if (!scope) this.bindAliases(id, [canonical, ...row.aliases])
        if (row.mode && row.decision) {
          this.db
            .prepare(
              `
            INSERT INTO idea_collection_meta VALUES (?, ?, ?)
            ON CONFLICT(entry_id) DO UPDATE SET mode = excluded.mode, decision = excluded.decision
            WHERE ? OR idea_collection_meta.decision = '待判断' AND excluded.decision = '入选'
          `,
            )
            .run(
              id,
              row.mode,
              row.decision,
              Number(!current || row.first_seen < Number(current.first_seen)),
            )
        }
        map.run(row.id, id)
      }

      for (const record of read('origin')) {
        const row = rowSchemas.origin.parse(JSON.parse(record.value as string))
        this.db
          .prepare('INSERT OR IGNORE INTO origins VALUES (?, ?, ?)')
          .run(mapped(row.entry_id), row.source, row.url)
      }
      for (const record of read('revision')) {
        const row = rowSchemas.revision.parse(JSON.parse(record.value as string))
        const id = mapped(row.entry_id)
        const content = JSON.stringify(row.content)
        addRevision.run(id, row.captured_at, content, id, content)
      }
      for (const record of read('annotation')) {
        const row = rowSchemas.annotation.parse(JSON.parse(record.value as string))
        if (row.account_id !== from) throw new Error('备份包含其他账号的个人标注')
        this.db
          .prepare('INSERT INTO annotations VALUES (?, ?, ?)')
          .run(to, mapped(row.entry_id), JSON.stringify(row.data))
      }
      for (const record of read('evidence')) {
        const row = rowSchemas.evidence.parse(JSON.parse(record.value as string))
        if (row.account_id !== from) throw new Error('备份包含其他账号的证据历史')
        this.db
          .prepare(
            'INSERT INTO evidence_history(account_id, entry_id, captured_at, evidence) VALUES (?, ?, ?, ?)',
          )
          .run(to, mapped(row.entry_id), row.captured_at, row.evidence)
      }
      for (const record of read('candidate')) {
        const row = rowSchemas.candidate.parse(JSON.parse(record.value as string))
        const key = canonicalKey(row.content.url)
        this.db
          .prepare(
            `
          INSERT INTO candidates VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source, key) DO UPDATE SET content = excluded.content,
            found_at = min(candidates.found_at, excluded.found_at), rank = excluded.rank,
            rule = excluded.rule, decision = excluded.decision
          WHERE coalesce(json_extract(excluded.content, '$.sourceVersion'), 0) >
            coalesce(json_extract(candidates.content, '$.sourceVersion'), 0)
            OR (coalesce(json_extract(excluded.content, '$.sourceVersion'), 0) =
              coalesce(json_extract(candidates.content, '$.sourceVersion'), 0)
              AND excluded.rule >= candidates.rule)
        `,
          )
          .run(
            row.source,
            key,
            JSON.stringify({ ...row.content, key }),
            row.found_at,
            row.rank,
            row.rule,
            row.decision,
          )
      }
      for (const record of read('coverage')) {
        const row = rowSchemas.coverage.parse(JSON.parse(record.value as string))
        this.cover(row.source, row.start, row.end, row.checked, row.gaps, row.version)
      }
      for (const record of read('setting')) {
        const { key, value } = rowSchemas.setting.parse(JSON.parse(record.value as string))
        const current = this.setting(key)
        if (
          /^collection:budget:(arxiv|repec|jisilu):\d{4}-\d{2}-\d{2}$/u.test(key) &&
          /^\d+$/u.test(value)
        )
          this.set(key, String(Math.max(Number(current ?? 0), Number(value))))
        else if (
          /^collection:(initial|frontier|oldest-observed):[a-z-]+$/u.test(key) &&
          /^\d+$/u.test(value)
        )
          this.set(key, String(Math.min(Number(current || value), Number(value))))
        else if (/^collection:manual:[a-z-]+:\d+:\d+$/u.test(key) && value) {
          const data = JSON.parse(value) as Record<string, unknown>
          const start = timestamp.parse(data.start)
          const end = timestamp.parse(data.end)
          if (start >= end) throw new Error('备份中的补采区间无效')
          this.set(key, JSON.stringify({ start, end }))
        } else if (/^collection:repair:[a-z-]+:\d+:\d+$/u.test(key) && value) {
          const imported = repairSchema.parse(JSON.parse(value))
          const local = current ? repairSchema.parse(JSON.parse(current)) : null
          if (local)
            imported.task.urls = [
              ...new Set([...(local.task.urls ?? []), ...(imported.task.urls ?? [])]),
            ]
          if (imported.task.urls?.length)
            this.set(
              key,
              JSON.stringify({
                ...imported,
                retry: Math.min(local?.retry ?? imported.retry, imported.retry),
              }),
            )
        } else if (/^collection:report-index:repec(?:-[a-z]+)?$/u.test(key) && value) {
          const local = current ? reportIndexSchema.parse(JSON.parse(current)) : []
          const imported = reportIndexSchema.parse(JSON.parse(value))
          this.set(key, JSON.stringify([...new Set([...local, ...imported])]))
        } else if (
          /^collection:task:([a-z-]+):(incremental|history)$/u.test(key) &&
          !current &&
          value
        ) {
          const task = backupScan.parse(JSON.parse(value))
          if (key.includes(':jisilu:')) {
            task.page = 1
            task.urls = undefined
            task.gaps = 0
          }
          if (key.includes(':arxiv:')) {
            task.page = key.endsWith(':history') ? 2 : 0
            task.offset = 0
          }
          this.set(key, JSON.stringify(task))
        } else if (
          !existingLibrary &&
          (key === 'enabled' || key === 'collection:history-paused') &&
          /^[01]$/u.test(value)
        )
          this.set(key, value)
        else if (
          !existingLibrary &&
          /^collection:(?:slot|history-turn):[a-z-]+$/u.test(key) &&
          /^\d+$/u.test(value)
        )
          this.set(key, value)
      }
      if (existingLibrary)
        this.db.prepare("DELETE FROM settings WHERE key LIKE 'collection:slot:%'").run()
      for (const record of read('run')) {
        const row = rowSchemas.run.parse(JSON.parse(record.value as string))
        const json = JSON.stringify(row)
        this.db
          .prepare(
            `
          INSERT INTO source_runs(source_id, attempted_at, status)
          SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM source_runs WHERE source_id = ? AND attempted_at = ? AND status = ?)
        `,
          )
          .run(row.id, row.attemptedAt, json, row.id, row.attemptedAt, json)
      }
      this.db.prepare('INSERT INTO imported_backups VALUES (?)').run(to)
    })
  }

  backup() {
    const temp = this.file + '.' + randomUUID() + '.tmp'
    try {
      this.db.prepare('VACUUM INTO ?').run(temp)
      chmodSync(temp, 0o600)
      renameSync(temp, this.file + '.bak')
    } finally {
      rmSync(temp, { force: true })
    }
  }

  close() {
    this.db.close()
  }
}
