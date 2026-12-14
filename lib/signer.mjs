/**
 * Read and write the relay as a smoke account, outside the apps — only for removing what a stopped run left where no
 * app can reach it any more (a comment on an issue that is already deleted).
 *
 * It signs on the device, as the apps do since PEEKS-7 (PEEKS-8): the account's browser holds its key open at Estiva
 * ID (see passkey.mjs), and a Ship tab asks Estiva ID's signer page in a frame, in Nostr's remote-signer words
 * (`{ id, method, params }` → `{ id, result } | { id, error }`, `@estiva-app/identity`'s device-signer.ts). The signer
 * answers under Ship's limits, so this can sign only what Ship may. The relay is asked with a NIP-98 header signed the
 * same way. The key never leaves the browser.
 */
import { createHash, randomBytes } from 'node:crypto'
import { ID } from './accounts.mjs'
import { RELAY } from './browser.mjs'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const now = () => Math.floor(Date.now() / 1000)
/** A signature takes a few ms; the frame's first load and its sign-in check take longer. */
const ANSWER_MS = 30_000

export async function signerOf(me) {
  const page = await me.open('ship', '/')

  /** Ask the signer on this device, from Ship's tab. */
  const ask = (method, params) =>
    page.evaluate(
      ({ origin, method, params, answerMs }) => {
        const kit = (window.__smokeSigner ??= (() => {
          const frame = document.createElement('iframe')
          frame.hidden = true
          frame.src = `${origin}/signer`
          const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }))
          document.body.append(frame)
          return { frame, loaded, next: 0 }
        })())
        return kit.loaded.then(
          () =>
            new Promise((resolve, reject) => {
              const id = `smoke-${Date.now()}-${kit.next++}`
              const timer = setTimeout(() => {
                removeEventListener('message', onMessage)
                reject(new Error(`the signer did not answer ${method} within ${answerMs / 1000} s`))
              }, answerMs)
              function onMessage(event) {
                if (event.origin !== origin || event.source !== kit.frame.contentWindow || event.data?.id !== id) return
                // "auth_url" is the signer's "locked": no key open on this browser (the Continue card's address).
                if (event.data.result === 'auth_url') return reject(new Error('the signer says no key is open on this browser'))
                clearTimeout(timer)
                removeEventListener('message', onMessage)
                if (event.data.error) reject(new Error(`the signer refused ${method}: ${event.data.error}`))
                else resolve(event.data.result)
              }
              addEventListener('message', onMessage)
              kit.frame.contentWindow.postMessage({ id, method, params }, origin)
            }),
        )
      },
      { origin: ID, method, params, answerMs: ANSWER_MS },
    )

  const pubkey = await ask('get_public_key', [])
  if (pubkey !== me.pubkey) throw new Error(`the signer answers for ${pubkey.slice(0, 8)}, not this account (${me.pubkey.slice(0, 8)})`)

  async function sign(event) {
    const { kind, tags = [], content = '' } = event
    return JSON.parse(await ask('sign_event', [JSON.stringify({ kind, tags, content, created_at: now() })]))
  }

  async function relay(path, payload) {
    const url = `https://${RELAY}${path}`
    const text = JSON.stringify(payload)
    const auth = await sign({ kind: 27235, tags: [['u', url], ['method', 'POST'], ['nonce', randomBytes(16).toString('hex')], ['payload', sha256(text)]] })
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}`, 'content-type': 'application/json' },
      body: text,
    })
    const body = await response.json().catch(() => null)
    if (!response.ok) throw new Error(`${path} answered ${response.status}: ${JSON.stringify(body).slice(0, 200)}`)
    return body
  }

  return {
    /** Events matching the filters (a list), as the relay answers `/query`. */
    async query(filters) {
      const body = await relay('/query', filters)
      return Array.isArray(body) ? body : (body?.events ?? [])
    },
    /** Delete one of this account's own events (kind:5 naming it by `e`, as Ship deletes a comment). */
    async remove(event) {
      const deletion = await sign({ kind: 5, tags: [['e', event.id], ['k', String(event.kind)]] })
      return relay('/events', deletion)
    },
  }
}
