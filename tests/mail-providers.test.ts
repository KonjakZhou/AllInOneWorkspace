import { afterEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { discoverSent, imap } from '../electron/mail/imap'
import type { ImapCredential } from '../electron/mail/provider'

const connect = vi.hoisted(() => vi.fn())
vi.mock('imapflow', () => ({
  ImapFlow: class {
    constructor(options: unknown) {
      return connect(options)
    }
  },
}))

afterEach(() => {
  vi.resetAllMocks()
})

const neteaseAccount: ImapCredential = {
  provider: 'netease',
  id: '7d805db7-2e80-46a9-b928-8fb1a3ab41db',
  email: 'test@163.com',
  password: 'client-code',
  sentPath: '已发送',
}
const signal = () => new AbortController().signal

describe('IMAP', () => {
  it('使用 TLS 和客户端 ID，枚举可选择的已发送文件夹', async () => {
    const mock = {
      on: vi.fn(),
      connect: vi.fn(),
      close: vi.fn(),
      list: vi.fn(async () => [
        { path: 'INBOX', flags: new Set() },
        { path: '已发送', flags: new Set(), specialUse: '\\Sent' },
        { path: '不允许打开', flags: new Set(['\\Noselect']) },
        { path: '其他文件夹', flags: new Set() },
      ]),
    }
    connect.mockReturnValue(mock)
    expect(await discoverSent(neteaseAccount, signal())).toEqual({ path: '已发送' })
    expect(await discoverSent(neteaseAccount, signal(), '丢失的文件夹')).toEqual({
      sentFolders: ['已发送', '其他文件夹'],
    })
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'imap.163.com',
        port: 993,
        secure: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        clientInfo: expect.objectContaining({ name: 'All In One Workspace' }),
      }),
    )
    expect(mock.close).toHaveBeenCalledTimes(2)
  })

  it.each([
    { provider: 'feishu', host: 'imap.feishu.cn', sentPath: 'Sent Items' },
    { provider: 'gmail', host: 'imap.gmail.com', sentPath: '[Gmail]/Sent Mail' },
  ] as const)('$provider 使用 TLS 和专用密码读写邮件', async ({ provider, host, sentPath }) => {
    const account: ImapCredential = {
      ...neteaseAccount,
      provider,
      email: 'test@example.com',
      sentPath,
    }
    const now = Date.now()
    const message = {
      uid: 9,
      internalDate: new Date(now),
      envelope: {
        subject: '测试邮件',
        from: [{ name: '发送者', address: 'from@example.com' }],
        messageId: '<original@example.com>',
      },
      threadId: '1278455344230334865',
      flags: new Set<string>(),
      bodyStructure: { type: 'text/plain', part: '1' },
    }
    const mock = {
      on: vi.fn(),
      connect: vi.fn(),
      close: vi.fn(),
      list: vi.fn(async () => [{ path: account.sentPath, flags: new Set(['\\Sent']) }]),
      getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
      mailbox: { uidValidity: 42n, exists: 1 },
      search: vi.fn(async () => [message.uid]),
      fetchAll: vi.fn(async () => [message]),
      fetchOne: vi.fn(async () => message),
      download: vi.fn(async () => ({ content: Readable.from(['测试正文']) })),
      messageFlagsAdd: vi.fn(async () => {
        message.flags.add('\\Seen')
        return true
      }),
    }
    connect.mockReturnValue(mock)
    expect(await discoverSent(account, signal())).toEqual({ path: account.sentPath })
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        host,
        port: 993,
        secure: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        auth: { user: 'test@example.com', pass: 'client-code' },
      }),
    )
    const range = { start: now - 1000, end: now + 1000 }
    const inbox = await imap.range(account, 'inbox', range, signal())
    const sent = await imap.range(account, 'sent', range, signal())
    expect(inbox.items[0]).toMatchObject({
      subject: '测试邮件',
      from: [{ name: '发送者', email: 'from@example.com' }],
      preview: '测试正文',
      inbox: true,
      unread: true,
    })
    expect(sent.items[0]).toMatchObject({ inbox: false, sent: true })
    const { id } = inbox.items[0]
    const refreshed = await imap.range(
      account,
      'inbox',
      range,
      signal(),
      new Map([[id, '缓存摘要']]),
    )
    expect(refreshed.items[0].preview).toBe('缓存摘要')
    expect(mock.download).toHaveBeenCalledTimes(2)
    const detail = await imap.detail(account, id, signal())
    expect(detail).toMatchObject({
      message: { unread: true },
      body: '测试正文',
    })
    if (provider === 'gmail') {
      expect(detail.gmail).toEqual({
        threadId: '11bdfc5cae0c8191',
        messageId: 'original@example.com',
      })
      expect(mock.fetchOne).toHaveBeenCalledWith('9', expect.objectContaining({ threadId: true }), {
        uid: true,
      })
    }
    expect(mock.getMailboxLock).toHaveBeenLastCalledWith('INBOX', { readOnly: true })
    expect(mock.messageFlagsAdd).not.toHaveBeenCalled()
    await imap.read(account, id, signal())
    expect(mock.getMailboxLock).toHaveBeenLastCalledWith('INBOX', { readOnly: false })
    expect(mock.messageFlagsAdd).toHaveBeenCalledWith('9', ['\\Seen'], { uid: true })
  })

  it('Gmail 拒绝凭证时提示使用目标账号的应用专用密码', async () => {
    const account: ImapCredential = {
      ...neteaseAccount,
      provider: 'gmail',
      email: 'test@gmail.com',
    }
    connect.mockReturnValue({
      on: vi.fn(),
      close: vi.fn(),
      connect: vi.fn().mockRejectedValue({ authenticationFailed: true }),
    })
    await expect(discoverSent(account, signal())).rejects.toMatchObject({
      kind: 'auth',
      message: expect.stringContaining('为该账号生成的应用专用密码'),
    })
  })

  it('区分 IMAP 的连接超时、服务端限流与命令拒绝', async () => {
    const mock = { on: vi.fn(), close: vi.fn(), connect: vi.fn(), list: vi.fn() }
    connect.mockReturnValue(mock)
    const account = { ...neteaseAccount, provider: 'feishu' } as const
    mock.connect.mockRejectedValueOnce({ code: 'GREETING_TIMEOUT' })
    await expect(discoverSent(account, signal())).rejects.toMatchObject({
      kind: 'network',
      message: '飞书邮箱 IMAP 连接或握手超时。',
    })
    mock.connect.mockRejectedValueOnce({ authenticationFailed: true, code: 'ETHROTTLE' })
    await expect(discoverSent(account, signal())).rejects.toMatchObject({ kind: 'quota' })
    mock.list.mockRejectedValueOnce({ responseStatus: 'NO' })
    await expect(discoverSent(account, signal())).rejects.toMatchObject({
      kind: 'api',
      message: '飞书邮箱 IMAP 服务器拒绝读取邮箱文件夹。',
    })
  })

  it('拒绝旧 UIDVALIDITY，更新当前邮件后核对 Seen', async () => {
    const release = vi.fn()
    const flags = new Set<string>()
    const mock = {
      on: vi.fn(),
      connect: vi.fn(),
      close: vi.fn(),
      mailbox: { uidValidity: 42n },
      getMailboxLock: vi.fn(async () => ({ release })),
      fetchOne: vi.fn(async () => ({ flags })),
      messageFlagsAdd: vi.fn(async () => {
        flags.add('\\Seen')
        return true
      }),
    }
    connect.mockReturnValue(mock)
    await expect(
      imap.read(neteaseAccount, JSON.stringify(['INBOX', '41', 11]), signal()),
    ).rejects.toThrow('邮件索引已更新')
    expect(mock.messageFlagsAdd).not.toHaveBeenCalled()
    await imap.read(neteaseAccount, JSON.stringify(['INBOX', '42', 11]), signal())
    expect(mock.messageFlagsAdd).toHaveBeenCalledWith('11', ['\\Seen'], { uid: true })
    expect(mock.fetchOne).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(2)
  })
})
