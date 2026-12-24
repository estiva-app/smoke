/**
 * 6. Sign in, and still be signed in when the next app opens; sign out, and nothing is left on the computer.
 *
 * What a person sees today: Smoke Test 2 arrives in a new browser that is signed in to Estiva ID only. Peek opens
 * signed in, with no sign-in screen, and its account menu names them; then Ship and Leaf, in the same browser, open
 * signed in too and show their name.
 * Each app turns Estiva ID's sign-in into its own on its first open, with no click. Peek also needs a key on the
 * device: a browser that never had one shows Estiva ID's Continue card on Peek's first open, and a tap on it opens
 * the key. This browser has its own profile (lib/passkey.mjs): the tap was made once, with a virtual passkey, and the
 * key stays open in it, so the run starts from the cookie only and the card is not shown again.
 *
 * Then they leave a comment unsent in Ship, close Peek and Ship and sign out in Leaf (LEAFO-12): the tab passes through Peek's and Ship's own pages and
 * comes back to Leaf's sign-in screen, and none of the three keeps what they read, or an unsent comment.
 *
 * Before that the sign-in runs out with all three open (PEEKS-32): each shows its sign-in screen, and once they sign in
 * again in this browser, all three are back by themselves, Ship on the issue it was on. After the sign-out it is the
 * other way round: they sign in again, and Leaf waits for a click.
 */
import { leaveUnsentInShip } from '../lib/comments.mjs'
import { runIssue } from '../lib/runIssue.mjs'
import { click, seeText } from '../lib/ui.mjs'

const NAME = 'Smoke Test 2'

export default {
  id: '6',
  title: 'Sign in once, and sign out everywhere',
  steps: [
    {
      name: 'Peek, then Ship, then Leaf: each opens signed in, in one new browser; they come back by themselves when the sign-in ran out and the person signs in again; signing out in Leaf empties all three',
      async run(t) {
        const me = await t.fresh(2)
        try {
          for (const app of ['peek', 'ship', 'leaf']) {
            // `open` fails when the app has not signed the account in within its deadline.
            const page = t.at(await me.open(app, '/'))
            if (app === 'peek') await signedInAs(page, NAME)
            else await seeText(page, NAME, { timeout: 60_000 })
          }
          const key = await me.holdKey()
          await comesBackByItself(t, me, key)
          await signsOutEverywhere(t, me)
          await waitsAfterTheSignOut(t, me, key)
        } finally {
          await me.close()
        }
      },
    },
  ],
}

const SIGN_IN_SCREEN = 'Continue with passkey'

async function comesBackByItself(t, me, key) {
  const issue = await runIssue(t)
  // Peek and Leaf are open from the step before; opening them again would only spend the relay's quota.
  const pages = { peek: me.tab('peek'), ship: await me.open('ship', `/issue/${issue.d}`), leaf: me.tab('leaf') }
  await me.settled()
  await me.signInEnds()
  await key.tell()
  for (const page of Object.values(pages)) await seeText(t.at(page), SIGN_IN_SCREEN, { timeout: 30_000 })
  // All three load at once when they come back.
  await me.calm()
  await me.signsInAgain(key)
  // Nobody touches the tabs from here on.
  await signedInAs(t.at(pages.peek), NAME)
  for (const app of ['ship', 'leaf']) await seeText(t.at(pages[app]), NAME, { timeout: 60_000 })
  const at = new URL(pages.ship.url()).pathname
  if (at !== `/issue/${issue.d}`) throw new Error(`Ship came back at ${at}, not on the issue it was on`)
}

async function waitsAfterTheSignOut(t, me, key) {
  const page = t.at(me.tab('leaf'))
  await me.signsInAgain(key)
  // Ten times what coming back takes to begin; the screen must still be there, and nothing else drawn.
  await page.waitForTimeout(10_000)
  await seeText(page, SIGN_IN_SCREEN, { timeout: 1000 })
}

async function signsOutEverywhere(t, me) {
  // Something is there to lose, or an empty app would pass for a cleared one.
  await leaveUnsentInShip(t, me, await runIssue(t), 'Not sent yet')
  for (const app of ['peek', 'ship']) await untilKept(me, app, 'before the sign-out', (has) => has.includes('what they read'))
  await untilKept(me, 'ship', 'before the sign-out', (has) => has.some((what) => what.includes('draft')))
  await me.settled()
  for (const app of ['peek', 'ship']) await me.leave(app)
  const page = t.at(await me.open('leaf', '/'))
  // Leaf keeps Home as it was last seen (LEAFO-5): without one here, its going would prove nothing.
  await untilKept(me, 'leaf', 'before the sign-out', (has) => has.includes('a page as last seen'))
  await click(page, /account menu|smoke test/i, { timeout: 30_000 })
  await click(page, 'Sign out', { timeout: 10_000 })
  await seeText(page, SIGN_IN_SCREEN, { timeout: 15_000 })
  for (const app of ['peek', 'ship', 'leaf']) await untilKept(me, app, 'after the sign-out', (has) => has.length === 0)
}

/** What an app keeps is written a moment after it is read, and Leaf ends its own clearing as its screen comes back. */
async function untilKept(me, app, when, right, end = Date.now() + 20_000) {
  const has = await me.kept(app)
  if (right(has)) return
  if (Date.now() > end) throw new Error(`${when}, ${app} keeps: ${has.join(', ') || 'nothing'}`)
  await new Promise((resolve) => setTimeout(resolve, 1000))
  return untilKept(me, app, when, right, end)
}

/** Peek shows only the account's initials in its corner; its account menu names the person. */
async function signedInAs(page, name) {
  await click(page, 'Account menu', { timeout: 60_000 })
  await seeText(page, name, { timeout: 10_000 })
  await page.keyboard.press('Escape')
}
