import { Worker } from 'node:worker_threads'

export class IdeaCollectionWorker {
  private worker?: Worker
  private disposed = false
  private paused = false
  private restart?: ReturnType<typeof setTimeout>
  private sequence = 0
  private waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  running = false
  issue = ''

  constructor(
    private directory: string,
    private changed: () => void,
  ) {}

  private getWorker() {
    if (this.disposed) throw new Error('采集服务已退出')
    if (this.worker) return this.worker
    const worker = new Worker(new URL('./ideas-worker.js', import.meta.url), {
      workerData: { directory: this.directory },
    })
    this.worker = worker
    worker.on(
      'message',
      (message: { type: string; running?: boolean; id?: number; error?: string }) => {
        if (message.type === 'changed') {
          this.running = Boolean(message.running)
          this.issue = ''
          this.changed()
        } else if (message.id !== undefined) {
          const request = this.waiting.get(message.id)
          this.waiting.delete(message.id)
          if (message.error) request?.reject(new Error(message.error))
          else request?.resolve()
        }
      },
    )
    worker.on('error', (error) => {
      this.issue = error instanceof Error ? error.message : String(error)
    })
    worker.on('exit', () => {
      this.worker = undefined
      this.running = false
      for (const request of this.waiting.values()) request.reject(new Error('采集服务已中断'))
      this.waiting.clear()
      if (this.disposed) return
      this.issue ||= '采集服务中断，稍后恢复'
      this.changed()
      if (!this.paused) this.restart = setTimeout(() => this.resume(), 15000).unref()
    })
    return worker
  }

  resume() {
    this.paused = false
    if (!this.disposed) this.getWorker().postMessage({ action: 'resume' })
  }

  suspend() {
    this.paused = true
    clearTimeout(this.restart)
    return this.worker ? this.request('suspend') : Promise.resolve()
  }

  refresh() {
    if (this.paused) throw new Error('正在迁移资料，请稍后刷新')
    return this.request('refresh')
  }

  private request(action: 'refresh' | 'suspend') {
    const worker = this.getWorker()
    const id = ++this.sequence
    return new Promise<void>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      worker.postMessage({ action, id })
    })
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.restart)
    this.worker?.postMessage({ action: 'dispose' })
  }
}
