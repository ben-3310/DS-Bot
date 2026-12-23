// `dsBotIm`: one message to a paired person's private chat, sent for another plugin of the same
// host through the connection that is already running. Fish Pocket sends the result of a scheduled
// task with it.
//
// This is not a reply. It has no IM origin, makes none and leaves the running turn's alone, so
// nothing else of a conversation starts to be forwarded. The caller must have its user choose the
// chat; a Bot gets no tool for this. `route` is an entry of `directChats`, kept by the caller, and
// everything it says is checked again, in the same tick, before a send.
//
// One call is at most one attempt, outside the send queues: those send again after a lost answer.
// Whether to try again is the caller's, and safe only for `retry`.
import { shouldHideSilentText } from '../constants.js'
import { isContextOnlySource } from '../context-messages.js'
import { chunkTelegram } from './format.js'

const TELEGRAM_LIMIT = 4096

/** Errors of a request that never reached the platform. */
const NEVER_LEFT = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * What an error of a send means: `retry` (it surely never left, or was turned away for now),
 * `failed` (the platform refused it) or `unknown` (it may have arrived). A text of several
 * messages may have arrived in part, whatever the error.
 */
export function directVerdict(error, single) {
  if (!single || error?.unknown === true || error?.stopped === true) return 'unknown'
  if (error?.status === 429) return 'retry'
  if (error?.status >= 400 && error?.status < 500) return 'failed'
  for (let at = error, depth = 0; at && depth < 5; at = at.cause, depth += 1) {
    if (NEVER_LEFT.has(at.code)) return 'retry'
    // Every address of the host was tried and none answered.
    if (Array.isArray(at.errors) && at.errors.length > 0 && at.errors.every(one => NEVER_LEFT.has(one?.code))) return 'retry'
  }
  return 'unknown'
}

const pairedAt = (conn, senderId) => (conn.paired ?? []).find(entry => entry.id === senderId)?.at ?? null

/** The service, on what `install` (index.js) keeps: `usable(id)` is a connection that may run now. */
export function createDirect({ rt, connections, runners, paired, bindingOf, usable, track, stopped }) {
  const own = (map, key) => (map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined)

  const refusal = (route) => {
    if (stopped()) return 'unavailable'
    const conn = own(connections(), route.connId)
    // Only Telegram: there a private chat's id is the person's, which is what pairing is by.
    if (conn === undefined || conn.platform !== 'telegram') return 'disconnected'
    if (conn.enabled === false) return 'disabled'
    if (conn.account?.id === undefined || conn.account.id !== route.accountId) return 'account-changed'
    if (own(conn.chats, route.chatKey)?.kind !== 'direct') return 'chat-gone'
    if (!paired(conn, route.chatKey)) return 'unpaired'
    // Taken away and given back since: the choice made before that does not come back with it.
    if (pairedAt(conn, route.chatKey) !== route.pairedAt) return 'paired-again'
    if (rt.botOf(route.botId) === undefined || bindingOf(conn, route.chatKey) !== `bot:${route.botId}`) return 'other-bot'
    return undefined
  }

  const runnerOf = (route) => {
    const runner = usable(route.connId) === undefined ? undefined : runners.get(route.connId)
    return runner !== undefined && !runner.stopped && typeof runner.handle?.send === 'function' && runner.accountId === route.accountId
      ? runner
      : undefined
  }

  return Object.freeze({
    /** The Bot whose own chat this Session is; undefined for a group's, a task's or any other. */
    botOfSession: sessionId => (rt.taskOwners.has(sessionId) ? undefined : rt.chatOwners.get(sessionId)),

    /** What a reader of the Bot's chat sees of an `assistant/message` event; '' when nothing. */
    textOf: (sessionId, event) => rt.displayItems(sessionId, [event])
      .filter(item => item.kind === 'bot' && typeof item.text === 'string' && !shouldHideSilentText(item.text, false))
      .map(item => item.text).join('\n\n').trim(),

    /** Whether a message of this source only adds context to a turn, and asks for nothing. */
    isContext: source => isContextOnlySource(source) === true,

    /** The private chats a Bot may be sent to: paired, and talking to that Bot. */
    directChats: botId => Object.values(connections()).flatMap(conn => Object.entries(conn.chats ?? {}).map(([chatKey, chat]) => ({
      connId: conn.id, chatKey, botId, accountId: conn.account?.id, pairedAt: pairedAt(conn, chatKey),
      title: chat.title ?? '', account: conn.account?.name ?? '',
    }))).filter(route => refusal(route) === undefined),

    /** Why `route` may not be written to now; undefined when it may. */
    refusal,

    /** Whether the connection of `route` is up, so that `send` would try. */
    ready: route => refusal(route) === undefined && runnerOf(route) !== undefined,

    /**
     * One attempt. Resolves to `{ state, code?, error?, messageId?, retryAfter? }`, never rejects:
     *   sent      the platform took it (`messageId`)
     *   blocked   not tried, `code` is the refusal
     *   retry     it surely did not arrive: `offline`, or `rate-limited` for `retryAfter` seconds
     *   failed    the platform refused it
     *   unknown   it may have arrived, whole (`unconfirmed`) or in part (`partial`)
     */
    async send(route, text) {
      const why = refusal(route)
      if (why !== undefined) return { state: 'blocked', code: why }
      const runner = runnerOf(route)
      if (runner === undefined) return { state: 'retry', code: 'offline' }
      const clean = rt.redactSecrets(text)
      const single = chunkTelegram(clean, TELEGRAM_LIMIT).length === 1
      try {
        const sent = await track(Promise.resolve(runner.handle.send({ key: route.chatKey, kind: 'direct', title: route.title }, { text: clean })))
        return sent?.messageId === undefined ? { state: 'unknown', code: 'unconfirmed' } : { state: 'sent', messageId: sent.messageId }
      } catch (error) {
        const state = directVerdict(error, single)
        return {
          state,
          code: state === 'failed' ? 'refused' : state === 'retry' ? (error?.status === 429 ? 'rate-limited' : 'offline') : single ? 'unconfirmed' : 'partial',
          error: rt.redactSecrets(String(error?.cause?.message ?? error?.message ?? error)).slice(0, 300),
          ...(Number(error?.retryAfter) > 0 ? { retryAfter: Number(error.retryAfter) } : {}),
        }
      }
    },
  })
}
