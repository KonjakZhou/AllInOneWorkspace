import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DatabaseSync } from 'node:sqlite'
import { createGunzip, createGzip } from 'node:zlib'
import { z } from 'zod'
import { parseExport, type WorkspaceExport } from '../../src/shared/model'
import type { IdeaArchive } from './archive'

const MAX_RECORD = 24 * 1024 * 1024
const MAX_EXPANDED = 2 * 1024 * 1024 * 1024
export const backupExtension = 'aiow-backup'

type TransferOptions = {
  signal?: AbortSignal
  progress?: (records: number) => void
}

const manifestSchema = z.object({
  format: z.literal('all-in-one-workspace-backup'),
  schemaVersion: z.literal(3),
  id: z.uuid(),
  workspace: z.unknown(),
})

export async function writeAccountBackup(
  file: string,
  directory: string,
  workspace: WorkspaceExport,
  archive: IdeaArchive,
  options: TransferOptions = {},
) {
  const temporary = file + '.' + randomUUID() + '.tmp'
  const staging = await mkdtemp(join(directory, 'export-'))
  let snapshot: DatabaseSync | undefined
  try {
    options.signal?.throwIfAborted()
    snapshot = archive.snapshot(join(staging, 'archive.sqlite'))
    const reader = snapshot
    function* records() {
      const hash = createHash('sha256')
      let count = 0
      const manifest =
        JSON.stringify({
          format: 'all-in-one-workspace-backup',
          schemaVersion: 3,
          id: randomUUID(),
          workspace,
        }) + '\n'
      hash.update(manifest)
      yield manifest
      for (const record of archive.backupRecords(reader, workspace.workspace.accountId)) {
        const line = JSON.stringify(record) + '\n'
        if (Buffer.byteLength(line) > MAX_RECORD) throw new Error('备份中有一条资料超过大小限制')
        hash.update(line)
        count++
        if (count % 100 === 0) options.progress?.(count)
        yield line
      }
      options.progress?.(count)
      yield JSON.stringify({ count, sha256: hash.digest('hex') }) + '\n'
    }
    await pipeline(
      Readable.from(records()),
      createGzip(),
      createWriteStream(temporary, { mode: 0o600, flags: 'wx' }),
      { signal: options.signal },
    )
    const handle = await open(temporary, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    options.signal?.throwIfAborted()
    await rename(temporary, file)
  } finally {
    snapshot?.close()
    await rm(temporary, { force: true })
    await rm(staging, { recursive: true, force: true })
  }
}

async function* lines(file: string, signal?: AbortSignal) {
  let length = 0
  let pending = Buffer.alloc(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      length += chunk.length
      callback(length > MAX_EXPANDED ? new Error('备份解压后超过 2 GiB') : null, chunk)
    },
  })
  const transfer = pipeline(createReadStream(file), createGunzip(), limiter, { signal })
  void transfer.catch(() => undefined)
  try {
    for await (const value of limiter) {
      const chunk = Buffer.concat([pending, value as Buffer])
      let from = 0
      for (let end = chunk.indexOf(10, from); end >= 0; end = chunk.indexOf(10, from)) {
        if (end - from > MAX_RECORD) throw new Error('备份记录超过大小限制')
        yield decoder.decode(chunk.subarray(from, end))
        from = end + 1
      }
      pending = chunk.subarray(from)
      if (pending.length > MAX_RECORD) throw new Error('备份记录超过大小限制')
    }
    await transfer
    if (pending.length) throw new Error('备份记录未完整结束')
  } finally {
    limiter.destroy()
    await transfer.catch(() => undefined)
  }
}

export async function readAccountBackup<T>(
  file: string,
  directory: string,
  apply: (workspace: WorkspaceExport, source: DatabaseSync, records: number) => Promise<T>,
  options: TransferOptions = {},
) {
  const staging = await mkdtemp(join(directory, 'import-'))
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(join(staging, 'records.sqlite'))
    db.exec(
      'CREATE TABLE records (type TEXT NOT NULL, value TEXT NOT NULL); CREATE INDEX records_type ON records(type)',
    )
    const insert = db.prepare('INSERT INTO records VALUES (?, ?)')
    const hash = createHash('sha256')
    let workspace: WorkspaceExport | undefined
    let count = 0
    let finished = false
    db.exec('BEGIN')
    for await (const line of lines(file, options.signal)) {
      const input: unknown = JSON.parse(line)
      if (finished) throw new Error('备份末尾有多余记录')
      if (!workspace) {
        const manifest = manifestSchema.parse(input)
        workspace = parseExport(manifest.workspace)
        hash.update(line + '\n')
        continue
      }
      if (input && typeof input === 'object' && 'sha256' in input) {
        const footer = z.object({ count: z.number().int(), sha256: z.string() }).parse(input)
        if (footer.count !== count || footer.sha256 !== hash.digest('hex'))
          throw new Error('备份校验失败')
        finished = true
      } else {
        const record = z
          .object({
            type: z.enum([
              'entry',
              'origin',
              'revision',
              'annotation',
              'evidence',
              'candidate',
              'coverage',
              'setting',
              'run',
            ]),
            value: z.record(z.string(), z.unknown()),
          })
          .parse(input)
        insert.run(record.type, JSON.stringify(record.value))
        hash.update(line + '\n')
        count++
        if (count % 100 === 0) options.progress?.(count)
      }
    }
    if (!workspace || !finished) throw new Error('备份不完整')
    db.exec('COMMIT')
    options.signal?.throwIfAborted()
    options.progress?.(count)
    return await apply(workspace, db, count)
  } finally {
    db?.close()
    await rm(staging, { recursive: true, force: true })
  }
}
