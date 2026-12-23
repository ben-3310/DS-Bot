import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { directVerdict } from '../src/host/im/direct.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = () => ({
  version: 1, mainBotIds: ['a'], revision: 0, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {},
  bots: {
    a: { id: 'a', name: 'Chief', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
})

/** The real host with a Telegram that records; Alex (100) is paired and talks to Bot a. */
async function start(t) {
  const sent = []
  const real = adapters.telegram
  let account = { id: '900', name: '@test_bot' }
  const fake = {
    id: 'telegram',
    answer: async () => ({ messageId: 55 }),
    check: async () => ({ account }),
    connect: (_fields, _env, handlers) => {
      fake.handlers = handlers
      handlers.onStatus({ state: 'ready', account })
      return { send: (chat, body) => { sent.push({ to: chat.key, text: body.text }); return fake.answer() }, edit: async () => {}, typing: async () => {}, stop: () => {} }
    },
  }
  adapters.telegram = fake
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-direct-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM()))
  const ctx = fakeContext()
  const provided = new Map()
  Object.assign(ctx, {
    provide: (name, value) => { provided.set(name, value) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: { prompt: async () => ({ ok: true }), selectModel: async () => {} },
    sessions: { flush: async () => true },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    adapters.telegram = real
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-secret-1234' } })
  const conn = Object.values(rt.state.im.connections)[0]
  conn.paired = [{ id: '100', name: 'Alex', at: 1 }, { id: '200', name: 'Sam', at: 1 }]
  conn.chats = {
    100: { kind: 'direct', title: 'Alex' },
    200: { kind: 'direct', title: 'Sam', target: { botId: 'b' } },
    300: { kind: 'direct', title: 'Stranger' },
    '-5': { kind: 'group', title: 'Family', target: { botId: 'a' } },
  }
  const im = provided.get('dsBotIm')
  assert.ok(im, 'the in-process dsBotIm service is registered')
  for (let i = 0; i < 200 && im.directChats('a').length === 0; i += 1) await delay(5)
  for (let i = 0; i < 200 && !im.ready(im.directChats('a')[0]); i += 1) await delay(5)
  sent.length = 0
  return { im, rt, ctx, conn, sent, fake, route: im.directChats('a')[0] }
}

test('dsBotIm sends one message to a paired private chat, without a message from it', async (t) => {
  const { im, sent, route, ctx } = await start(t)
  assert.deepEqual(route, { connId: route.connId, chatKey: '100', botId: 'a', accountId: '900', pairedAt: 1, title: 'Alex', account: '@test_bot' })
  assert.equal(im.ready(route), true)
  assert.deepEqual(await im.send(route, 'result-4711'), { state: 'sent', messageId: 55 })
  assert.deepEqual(sent, [{ to: '100', text: 'result-4711' }])
  assert.ok(![...ctx.registeredTools.keys()].some(name => /direct/i.test(name)), 'a Bot has no tool for it')
})

test('sending makes no IM origin: the Bot\'s next words stay in the app', async (t) => {
  const { im, rt, ctx, sent, route } = await start(t)
  await im.send(route, 'one')
  assert.equal(rt.peekImOrigin('a'), undefined)
  for (const [type, data] of [
    ['turn/start', { turn: 1 }],
    ['user/message', { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'task' }] }],
    ['assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'only in the app' }] } }],
    ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
  ]) {
    for (const listener of ctx.listeners.get('session/event') ?? []) if (listener.length >= 2) listener({ id: 'a' }, { type, data, time: 1 })
  }
  await delay(20)
  await rt.imWhenIdle()
  assert.deepEqual(sent.map(one => one.text), ['one'])
})

test('only paired private chats that talk to the Bot are offered', async (t) => {
  const { im } = await start(t)
  assert.deepEqual(im.directChats('a').map(one => one.chatKey), ['100'])
  assert.deepEqual(im.directChats('b').map(one => one.chatKey), ['200'])
  assert.deepEqual(im.directChats('nobody'), [])
  assert.equal(im.botOfSession('a'), 'a')
  assert.equal(im.botOfSession('r1'), undefined)
})

test('access that is gone blocks the send, each with its reason', async (t) => {
  const { im, rt, conn, sent, route } = await start(t)
  const before = structuredClone(conn)
  const gone = {
    disconnected: () => { conn.platform = 'slack' },
    disabled: () => { conn.enabled = false },
    'account-changed': () => { conn.account = { id: '901' } },
    'chat-gone': () => { delete conn.chats['100'] },
    unpaired: () => { conn.paired = [] },
    'paired-again': () => { conn.paired[0].at = 2 },
    'other-bot': () => { conn.chats['100'].target = { botId: 'b' } },
  }
  for (const [code, change] of Object.entries(gone)) {
    change()
    assert.deepEqual(await im.send(route, 'text'), { state: 'blocked', code })
    assert.equal(im.ready(route), false)
    for (const key of Object.keys(conn)) delete conn[key]
    Object.assign(conn, structuredClone(before))
  }
  for (const connId of ['constructor', 'none']) assert.equal(im.refusal({ ...route, connId }), 'disconnected')
  for (const chatKey of ['constructor', '-5']) assert.equal(im.refusal({ ...route, chatKey }), 'chat-gone')
  delete rt.state.im.connections[route.connId]
  assert.equal((await im.send(route, 'text')).code, 'disconnected')
  assert.deepEqual(sent, [])
})

test('one call is one attempt, and says what became of it', async (t) => {
  const { im, sent, fake, route } = await start(t)
  const answers = async (error, text = 'text') => {
    fake.answer = async () => { throw error }
    sent.length = 0
    const result = await im.send(route, text)
    await delay(20)
    assert.equal(sent.length, 1, 'nothing is queued to go again')
    return result
  }
  assert.deepEqual(await answers(Object.assign(new Error('no answer'), { unknown: true })), { state: 'unknown', code: 'unconfirmed', error: 'no answer' })
  assert.deepEqual(await answers(Object.assign(new Error('slow down'), { status: 429, retryAfter: 3 })), { state: 'retry', code: 'rate-limited', error: 'slow down', retryAfter: 3 })
  assert.equal((await answers(new TypeError('fetch failed', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) }))).code, 'offline')
  const refused = await answers(Object.assign(new Error('blocked by tok-secret-1234'), { status: 403 }))
  assert.deepEqual([refused.state, refused.code], ['failed', 'refused'])
  assert.ok(!refused.error.includes('tok-secret-1234'), 'an error is shown without the token')
  assert.deepEqual((await answers(Object.assign(new Error('x'), { status: 403 }), 'word '.repeat(2000))).code, 'partial')
  fake.answer = async () => ({})
  assert.deepEqual(await im.send(route, 'text'), { state: 'unknown', code: 'unconfirmed' })
})

test('a stopped host sends nothing', async (t) => {
  const { im, ctx, sent, route } = await start(t)
  await ctx.dispose()
  assert.deepEqual(await im.send(route, 'text'), { state: 'blocked', code: 'unavailable' })
  assert.deepEqual(im.directChats('a'), [])
  assert.deepEqual(sent, [])
})

test('what an error of a send means', () => {
  const caused = code => new TypeError('fetch failed', { cause: Object.assign(new Error(), { code }) })
  assert.equal(directVerdict(caused('ECONNREFUSED'), true), 'retry')
  assert.equal(directVerdict(caused('ECONNRESET'), true), 'unknown')
  assert.equal(directVerdict(caused('ENOTFOUND'), false), 'unknown', 'an earlier part may have arrived')
  assert.equal(directVerdict(Object.assign(new Error(), { status: 502 }), true), 'unknown')
  assert.equal(directVerdict(Object.assign(new Error(), { errors: [{ code: 'ECONNREFUSED' }, { code: 'ENETUNREACH' }] }), true), 'retry')
  assert.equal(directVerdict(Object.assign(new Error(), { stopped: true }), true), 'unknown')
})
