/**
 * The key Peek needs. Peek signs and decrypts on the person's device: a browser signed in to Estiva ID with no key open
 * is sent, on Peek's first open, to `id.estiva.app/unlock`, a Continue card whose button asks for a passkey. The smoke
 * accounts sign in with the test login and have no passkey of their own, so a browser of theirs is given one key, once.
 *
 * Each account's browser keeps a profile of its own (`~/.cache/estiva-smoke/profile-smoke<n>[-fresh]`), and the opened
 * key sits in Estiva ID's storage in it, so it is made once and every later run finds it there: no new passkey, and no
 * card. A virtual passkey (Chromium's CDP WebAuthn, with PRF) cannot be exported and imported into another context
 * (the PRF secret does not travel: 11 Dec, the card answered "Couldn't open Peek"), and Estiva ID has no way to delete
 * a passkey, so one passkey per fresh profile is the least that works. A lost profile makes one more.
 */
import { ID } from './accounts.mjs'

const OPTIONS = {
  protocol: 'ctap2',
  ctap2Version: 'ctap2_1',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
  hasPrf: true,
}

/** The pubkey of the key open at Estiva ID in this browser, or null. */
export const heldKey = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('estiva-device-key', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('key')
        open.onerror = () => resolve(null)
        open.onsuccess = () => {
          try {
            const get = open.result.transaction('key').objectStore('key').get('current')
            get.onsuccess = () => {
              open.result.close()
              resolve(get.result?.pubkey ?? null)
            }
            get.onerror = () => resolve(null)
          } catch {
            resolve(null)
          }
        }
      }),
  )

/**
 * Hold on to the key open in this browser, on a page of Estiva ID's that runs none of its code: the browser never gives
 * the key out, but a page may put back what it read. `putBack()` then does what a passkey tap in another app does last:
 * the key is open again, and every open app's signer is told. No passkey is made, so none piles up on the account.
 */
export async function holdKey(context) {
  const page = await context.newPage()
  await page.goto(`${ID}/version.json`)
  const held = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('estiva-device-key', 1)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const get = open.result.transaction('key').objectStore('key').get('current')
          get.onerror = () => reject(get.error)
          get.onsuccess = () => {
            open.result.close()
            globalThis.heldKey = get.result
            resolve(Boolean(get.result))
          }
        }
      }),
  )
  if (!held) throw new Error('no key is open at Estiva ID in this browser')
  const tell = () => new BroadcastChannel('estiva-device-key').postMessage('changed')
  return {
    /** Every open app's signer looks at the sign-in now, not at its next look within 3 minutes. */
    tell: () => page.evaluate(tell),
    async putBack() {
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('estiva-device-key', 1)
            open.onerror = () => reject(open.error)
            open.onsuccess = () => {
              const write = open.result.transaction('key', 'readwrite')
              write.objectStore('key').put(globalThis.heldKey, 'current')
              write.objectStore('key').put({ pubkey: globalThis.heldKey.pubkey, at: Date.now() }, 'kept')
              write.onerror = () => reject(write.error)
              write.oncomplete = () => {
                open.result.close()
                resolve()
              }
            }
          }),
      )
      await page.evaluate(tell)
    },
  }
}

/**
 * Make sure this profile holds account `n`'s key at Estiva ID. When it does not: enrol one virtual passkey, sign in with
 * it (which opens the key on this browser) and put the test login's cookie back. `fresh(n)` and `setCookie` are the
 * caller's, since Estiva ID asks for a recent sign-in before it adds a passkey. Returns the sign-in now in use.
 */
export async function ensureKey(context, n, signIn, { fresh, setCookie }) {
  const page = await context.newPage()
  try {
    await page.goto(`${ID}/`)
    if ((await heldKey(page)) === signIn.pubkey) return signIn
    const recent = await fresh(n)
    await setCookie(recent)
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable', { enableUI: false })
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: OPTIONS })
    await page.goto(`${ID}/`)
    const status = await page.evaluate(async () => {
      const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
      const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      const options = await (await fetch('/auth/credentials/options', { method: 'POST', credentials: 'include' })).json()
      if (!options.challenge) throw new Error(`credential options: ${JSON.stringify(options).slice(0, 200)}`)
      const credential = await navigator.credentials.create({
        publicKey: {
          ...options,
          challenge: b64(options.challenge),
          user: { ...options.user, id: b64(options.user.id) },
          // A browser refuses a list longer than 64. The list only keeps a device from enrolling twice, and this
          // virtual one is new each time, so an account with more passkeys than that loses nothing by the cut.
          excludeCredentials: (options.excludeCredentials ?? []).slice(0, 64).map((c) => ({ ...c, id: b64(c.id) })),
          extensions: { prf: {} },
        },
      })
      const response = await fetch('/auth/register/verify', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: credential.id,
          rawId: enc(credential.rawId),
          type: credential.type,
          response: {
            clientDataJSON: enc(credential.response.clientDataJSON),
            attestationObject: enc(credential.response.attestationObject),
            transports: credential.response.getTransports?.() ?? [],
          },
          clientExtensionResults: {},
        }),
      })
      return response.status
    })
    if (status !== 200) throw new Error(`passkey enrolment for smoke-${n}: ${status}`)
    // Signing in with the passkey is what opens the key on this browser.
    await context.clearCookies()
    await page.goto(`${ID}/`)
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
    const end = Date.now() + 30_000
    while ((await heldKey(page).catch(() => null)) !== recent.pubkey) {
      if (Date.now() > end) throw new Error(`smoke-${n}: the key did not open at Estiva ID within 30 s of the passkey sign-in`)
      await page.waitForTimeout(500)
    }
    await context.clearCookies()
    await setCookie(recent)
    return recent
  } finally {
    await page.close()
  }
}
