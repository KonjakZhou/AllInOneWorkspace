import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const TTL = 24 * 3_600_000
const LIMIT = 200 * 1024 * 1024
const MEMORY_LIMIT = 4 * 1024 * 1024
type Entry = { at: number; text: string }

export class IdeaSourceCache {
  private memory = new Map<string, Entry>()
  private bytes = 0
  private prune: Promise<void> = Promise.resolve()

  constructor(private directory?: string) {}

  private key(url: string) {
    return (
      createHash('sha256')
        .update('public-trading-ideas-v1\n' + url)
        .digest('hex') + '.json'
    )
  }

  private remember(key: string, value: Entry) {
    const existing = this.memory.get(key)
    if (existing) this.bytes -= Buffer.byteLength(existing.text)
    this.memory.delete(key)
    this.memory.set(key, value)
    this.bytes += Buffer.byteLength(value.text)
    for (const [id, item] of this.memory) {
      if (this.bytes <= MEMORY_LIMIT) break
      this.memory.delete(id)
      this.bytes -= Buffer.byteLength(item.text)
    }
  }

  async read(url: string, load: () => Promise<string>) {
    const host = new URL(url).hostname
    const disk = host !== 'www.jisilu.cn' && this.directory
    const maxAge =
      host === 'www.jisilu.cn'
        ? 15_000
        : host === 'export.arxiv.org'
          ? 5 * 60_000
          : url.includes('/n/nep-')
            ? 15 * 60_000
            : TTL
    const key = this.key(url)
    const now = Date.now()
    const entry = this.memory.get(key)
    if (entry && now - entry.at < maxAge) {
      this.remember(key, entry)
      return entry.text
    }
    if (disk) {
      try {
        const value = JSON.parse(await readFile(join(disk, key), 'utf8')) as Partial<Entry>
        if (
          typeof value.text === 'string' &&
          typeof value.at === 'number' &&
          value.at <= now &&
          now - value.at < maxAge
        ) {
          const valid = { text: value.text, at: value.at }
          this.remember(key, valid)
          return valid.text
        }
      } catch {
        // An unavailable cache can always be rebuilt by reading the public source.
      }
    }
    const text = await load()
    const value = { at: Date.now(), text }
    this.remember(key, value)
    if (disk) {
      this.prune = this.prune.then(async () => {
        const path = join(disk, key)
        const temporary = path + '.tmp'
        try {
          await mkdir(disk, { recursive: true, mode: 0o700 })
          await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
          await rename(temporary, path)
          await this.cleanup(disk, value.at)
        } catch {
          await rm(temporary, { force: true }).catch(() => undefined)
        }
      })
    }
    return text
  }

  private async cleanup(directory: string, now: number) {
    const files = await readdir(directory)
    const stats = await Promise.all(
      files
        .filter((file) => /^[a-f0-9]{64}\.json$/u.test(file))
        .map(async (file) => {
          const path = join(directory, file)
          const result = await stat(path)
          return { path, at: result.mtimeMs, bytes: result.size }
        }),
    )
    let bytes = stats.reduce((sum, file) => sum + file.bytes, 0)
    for (const file of stats.sort((a, b) => a.at - b.at)) {
      if (bytes <= LIMIT && now - file.at <= TTL) break
      await rm(file.path, { force: true })
      bytes -= file.bytes
    }
  }
}
