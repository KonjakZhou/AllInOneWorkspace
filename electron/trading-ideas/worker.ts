import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { IdeaService } from './service'
import { collectors } from './sources'

const port = parentPort!
const directory = workerData.directory as string
const sources = collectors(fetch, join(directory, '..', 'cache', 'trading-ideas-v1'))
const service = new IdeaService(directory, sources, () => {
  port.postMessage({ type: 'changed', running: service.running })
})

port.on(
  'message',
  async (message: { action: 'resume' | 'refresh' | 'suspend' | 'dispose'; id?: number }) => {
    try {
      if (message.action === 'dispose') {
        service.dispose()
        port.close()
      } else if (message.action === 'suspend') {
        await service.suspend()
      } else if (message.action === 'refresh') {
        await service.refresh()
      } else {
        service.start()
      }
      if (message.id !== undefined) port.postMessage({ type: 'done', id: message.id })
    } catch (error) {
      if (message.id !== undefined)
        port.postMessage({
          type: 'done',
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
        })
    }
  },
)
