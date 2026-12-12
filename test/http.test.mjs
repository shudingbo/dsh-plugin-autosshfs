import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { handleRpcRequest, registerApi, RPC_PATH } from '../host/http.js'

/**
 * Build a request stream carrying one body.
 * @param {{ method?: string, body?: string, headers?: Record<string, string> }} input - request shape.
 * @returns {import('node:stream').PassThrough} the fake request.
 */
function request({ method = 'POST', body = '', headers = {} } = {}) {
  const stream = new PassThrough()
  stream.method = method
  stream.headers = { host: '127.0.0.1:3090', 'content-type': 'application/json', ...headers }
  stream.url = RPC_PATH
  stream.end(body)
  return stream
}

/**
 * Build a response that records what the handler wrote.
 * @returns {{ res: Record<string, any>, status: () => number, body: () => string }} the fake response.
 */
function response() {
  const state = { statusCode: 200, headers: {}, chunks: [] }
  const res = {
    writeHead(status, headers) {
      state.statusCode = status
      Object.assign(state.headers, headers ?? {})
      return res
    },
    end(chunk) {
      if (chunk !== undefined) state.chunks.push(String(chunk))
    },
  }
  return {
    res,
    status: () => state.statusCode,
    headers: () => state.headers,
    body: () => state.chunks.join(''),
  }
}

/**
 * Build the minimal context `registerApi` needs, recording each registration.
 * @param {{ connection?: boolean }} input - which optional services exist.
 * @returns {{ ctx: Record<string, any>, routes: Record<string, any>[], disposers: number }} the fake host.
 */
function host({ connection = true } = {}) {
  const routes = []
  const state = { disposers: 0 }
  const services = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => { state.disposers++ }
      },
    },
    connection: {},
  }
  const ctx = {
    get(name) {
      if (name === 'connection' && !connection) return undefined
      return services[name]
    },
    effect(factory) {
      const dispose = factory()
      return () => { dispose() }
    },
  }
  return {
    ctx,
    routes,
    get disposers() { return state.disposers },
  }
}

test('the route path is the documented /api path', () => {
  assert.equal(RPC_PATH, '/api/autosshfs/rpc')
})

test('the route declares required authentication and one exact path', () => {
  const env = host()
  const service = { call: async () => ({ ok: true }) }
  registerApi(env.ctx, service)

  assert.equal(env.routes.length, 1)
  const [route] = env.routes
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, RPC_PATH)
  // WebServer answers the declaration through Connection's authorization
  // listener; the handler itself performs no admission.
  assert.equal(route.auth, 'required')
  assert.equal(typeof route.handler, 'function')
})

test('a composition without connection registers no route', () => {
  const env = host({ connection: false })
  registerApi(env.ctx, { call: async () => ({ ok: true }) })
  assert.equal(env.routes.length, 0)
})

test('the registered handler serves an admitted request', async () => {
  const env = host()
  const seen = []
  registerApi(env.ctx, {
    call: async (action, payload) => {
      seen.push([action, payload])
      return { ok: true, action, data: { summary: { total: 0 } } }
    },
  })
  const [route] = env.routes

  const output = response()
  // WebServer passes the admitted Peer as the third argument; the handler
  // ignores it because the route declaration already settled access.
  await route.handler(request({ body: '{"action":"state"}' }), output.res, { principal: { kind: 'owner' } })

  assert.equal(output.status(), 200)
  assert.deepEqual(seen, [['state', {}]])
  assert.deepEqual(JSON.parse(output.body()), { ok: true, action: 'state', data: { summary: { total: 0 } } })
})

test('method, content type, and body are validated', async () => {
  const cases = [
    { req: request({ method: 'GET' }), status: 405, pattern: /method not allowed/u },
    { req: request({ headers: { 'content-type': 'text/plain' } }), status: 415, pattern: /application\/json/u },
    { req: request({ body: '{ nope' }), status: 400, pattern: /invalid-json/u },
    { req: request({ body: '{}' }), status: 400, pattern: /action/u },
    { req: request({ body: '[]' }), status: 400, pattern: /JSON object/u },
    { req: request({ body: '{"action":"   "}' }), status: 400, pattern: /action/u },
  ]
  for (const item of cases) {
    const output = response()
    await handleRpcRequest({
      req: item.req,
      res: output.res,
      service: { call: async () => ({ ok: true }) },
    })
    assert.equal(output.status(), item.status, `status for ${JSON.stringify(item.req.body)}`)
    assert.match(output.body(), item.pattern)
  }
})

test('a valid request dispatches the action and its payload', async () => {
  const output = response()
  const seen = []
  await handleRpcRequest({
    req: request({ body: JSON.stringify({ action: 'mount', payload: { name: 'project' } }) }),
    res: output.res,
    service: {
      call: async (action, payload) => {
        seen.push([action, payload])
        return { ok: true, action, data: { summary: { total: 1, ok: 1 } } }
      },
    },
  })
  assert.equal(output.status(), 200)
  assert.deepEqual(seen, [['mount', { name: 'project' }]])
  assert.deepEqual(JSON.parse(output.body()), { ok: true, action: 'mount', data: { summary: { total: 1, ok: 1 } } })
  assert.equal(output.headers()['cache-control'], 'no-store')
})

test('a missing payload becomes an empty object', async () => {
  const output = response()
  let received
  await handleRpcRequest({
    req: request({ body: '{"action":"state"}' }),
    res: output.res,
    service: { call: async (_action, payload) => { received = payload; return { ok: true } } },
  })
  assert.deepEqual(received, {})
})

test('a body over the limit is refused with 413', async () => {
  const output = response()
  const big = JSON.stringify({ action: 'state', payload: { blob: 'x'.repeat(300 * 1024) } })
  await handleRpcRequest({
    req: request({ body: big }),
    res: output.res,
    service: { call: async () => ({ ok: true }) },
  })
  assert.equal(output.status(), 413)
})

test('a service throw becomes a 500 envelope', async () => {
  const output = response()
  await handleRpcRequest({
    req: request({ body: '{"action":"state"}' }),
    res: output.res,
    service: { call: async () => { throw new Error('boom') } },
  })
  assert.equal(output.status(), 500)
  assert.equal(JSON.parse(output.body()).error.message, 'boom')
})
