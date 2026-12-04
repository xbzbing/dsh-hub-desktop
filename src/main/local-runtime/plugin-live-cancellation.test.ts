import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createLivePluginClient, type LivePluginClient } from './plugin-live-client'

const servers: Server[] = []
const clients: LivePluginClient[] = []
async function clientFor(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  signal: AbortSignal
) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected an isolated TCP fixture')
  const client = createLivePluginClient(
    { accessUrl: `http://127.0.0.1:${address.port}/`, port: address.port },
    { preparationSignal: signal }
  )
  clients.push(client)
  return client
}
afterEach(async () => {
  for (const client of clients.splice(0)) client.close()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
  }
})

describe('live preparation cancellation', () => {
  it('an already cancelled preparation sends no authentication request', async () => {
    const controller = new AbortController()
    controller.abort()
    let requests = 0
    const client = await clientFor((_request, response) => {
      requests++
      response.end('ok')
    }, controller.signal)
    await expect(client.connect()).rejects.toMatchObject({
      outcome: 'rejected',
      code: 'preparation-cancelled'
    })
    expect(requests).toBe(0)
  })

  it('cancels an in-flight inventory read without waiting for its full network deadline', async () => {
    const controller = new AbortController()
    let observed!: () => void
    const readStarted = new Promise<void>((resolve) => {
      observed = resolve
    })
    const client = await clientFor((request, response) => {
      if (request.method === 'GET') response.end('fixture')
      else observed()
    }, controller.signal)
    const operation = client.call('listBundles', {}).catch((error: unknown) => error)
    await readStarted
    controller.abort()
    expect(await operation).toMatchObject({ outcome: 'rejected', code: 'preparation-cancelled' })
  })

  it('a preparation signal does not interrupt a dispatched mutator or claim Host cancellation', async () => {
    const controller = new AbortController()
    let observed!: () => void
    const writeStarted = new Promise<void>((resolve) => {
      observed = resolve
    })
    let complete!: () => void
    const client = await clientFor((request, response) => {
      if (request.method === 'GET') {
        response.end('fixture')
        return
      }
      let bytes = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => {
        bytes += chunk
      })
      request.on('end', () => {
        const { rpcId } = JSON.parse(bytes) as { rpcId: string }
        complete = () =>
          response.end(
            JSON.stringify({
              type: 'server-response',
              rpcId,
              result: { ok: true, value: { completed: true } }
            })
          )
        observed()
      })
    }, controller.signal)
    const operation = client.call('installBundle', { spec: 'fixture-plugin' })
    await writeStarted
    controller.abort()
    complete()
    await expect(operation).resolves.toEqual({ completed: true })
  })
})
