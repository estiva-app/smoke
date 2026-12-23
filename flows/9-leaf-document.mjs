/**
 * 9. Leaf: make a document, write in it, comment on a block.
 *
 * What a person sees today: Smoke Test 2 presses New document on Leaf's Home, names it and picks the QA team, and Leaf
 * opens it. They type a line in it, select the line's words and press Comment, and write a comment, which shows in the
 * Comments column. They mark the line as a Decision, open it beside the page (no Accept), delete it, Undo, and
 * delete it again (HIGH-4). Opened again, the line and the comment are there. The run deletes the document.
 */
import { deleteDocument, makeDocument } from '../lib/leaf.mjs'
import { click, seeText, until } from '../lib/ui.mjs'

const TEAM = 'QA'
const BODY = 'main [contenteditable][aria-label="Document"]'

/** Delete on the signal's own panel: the page holds other Delete buttons, hidden until hovered (a comment's). */
async function panelDelete(page) {
  await page.locator('[data-highlight-panel]').getByRole('button', { name: 'Delete', exact: true }).first().click({ timeout: 10_000 })
}

/** Undo on the "Deleted …" notice itself: the editor has an Undo of its own, which undoes the last edit instead. */
async function noticeUndo(page) {
  const undo = page.getByRole('button', { name: 'Undo', exact: true })
  await page.locator('*').filter({ hasText: /^Deleted “/ }).filter({ has: undo }).last().getByRole('button', { name: 'Undo', exact: true }).click({ timeout: 10_000 })
}

export default {
  id: '9',
  title: 'Leaf: a document made, written in and commented on a block',
  steps: [
    {
      name: 'Leaf: Smoke Test 2 makes a document in the QA team',
      async run(t) {
        const title = `Smoke run ${t.word}, ${t.stamp}: a document`
        const made = await makeDocument(t, t.two, TEAM, title)
        t.state.document = { d: made.d, title }
        t.made(`the run's document "${title}"`, () => deleteDocument(t.two, t.state.document))
      },
    },
    {
      name: 'Leaf: Smoke Test 2 writes a line in it',
      async run(t) {
        const page = t.at(await t.two.open('leaf', `/document/${t.state.document.d}`))
        t.state.line = `Written by the smoke test in Leaf, ${t.stamp}.`
        await page.locator(BODY).click({ timeout: 60_000 })
        await page.keyboard.type(t.state.line)
        await seeText(page, t.state.line, { scope: BODY })
        // Leaf saves the text when you leave it: click the title, as a person moves on.
        await page.locator('main h1').first().click()
        await t.two.settled()
      },
    },
    {
      // LFB-31: the page closed before its text was saved, and the words were gone with nothing said.
      name: 'Leaf: a line typed as the page is closed is there when Leaf is opened again',
      async run(t) {
        const page = t.at(await t.two.open('leaf', `/document/${t.state.document.d}`))
        await seeText(page, t.state.line, { timeout: 60_000, scope: BODY })
        const line = `Closed with the caret here, ${t.stamp}.`
        await page.locator(BODY).getByText(t.state.line).first().click()
        await page.keyboard.press('Control+End')
        await page.keyboard.press('Enter')
        await page.keyboard.type(line)
        await seeText(page, line, { scope: BODY })
        // The caret is still in the text: nothing has told Leaf to save it.
        await page.goto('about:blank')
        await t.two.open('leaf', '/')
        // Read as the other person: this browser shows its own words even when they reached nobody.
        const theirs = t.at(await t.one.open('leaf', `/document/${t.state.document.d}`))
        await seeText(theirs, line, { timeout: 60_000, scope: BODY })
        await t.two.settled()
      },
    },
    {
      name: 'Leaf: Smoke Test 2 comments on the line',
      async run(t) {
        const page = t.at(await t.two.open('leaf', `/document/${t.state.document.d}`))
        await seeText(page, t.state.line, { timeout: 60_000, scope: BODY })
        // Select the line's words, as a person drags across them, then press Comment.
        await page.locator(BODY).getByText(t.state.line).first().click({ clickCount: 3 })
        await until(page, 'the line to be selected', (line) => window.getSelection().toString().includes(line), t.state.line, 10_000)
        await click(page, 'Comment', { exact: true, timeout: 10_000 })
        // Comment moves the typing to a comment box; typed into the page, the words would become the page's (19 Nov).
        await until(page, 'a comment box to take the typing', (body) => {
          const at = document.activeElement
          return at?.isContentEditable && !at.closest(body)
        }, BODY, 10_000)
        t.state.blockComment = `A comment on the line, ${t.stamp}.`
        await page.keyboard.type(t.state.blockComment)
        const sent = t.two.stats.published.length
        await page.keyboard.press('Enter')
        // Sent, not only on screen: words still in the comment box are on screen too, and twice on 22 Dec this passed on
        // them and the next step reloaded the page before Leaf had sent the comment (LFB-35).
        const isComment = (e) => e.kind === 1111 && e.raw.includes(t.state.blockComment)
        if (!(await t.two.sent(sent, isComment))) {
          const after = t.two.stats.published.slice(sent)
          throw new Error(`Leaf sent no comment in 30 s after Enter (it sent kinds: ${after.map((e) => e.kind).join(', ') || 'nothing'})`)
        }
        await until(page, 'the comment\'s card beside the page', (words) =>
          [...document.querySelectorAll('[data-conversation-item]')].some((card) => card.innerText.includes(words)), t.state.blockComment, 30_000)
        await until(page, 'the comment box to be empty once the comment is sent', ({ words, body }) =>
          ![...document.querySelectorAll('[contenteditable]')].some((box) => !box.closest(body) && box.innerText.includes(words)),
        { words: t.state.blockComment, body: BODY }, 10_000)
      },
    },
    {
      name: 'Leaf: Smoke Test 2 marks the line as a Decision and opens it, with no Accept',
      async run(t) {
        const page = t.at(await t.two.open('leaf', `/document/${t.state.document.d}`))
        await seeText(page, t.state.line, { timeout: 60_000, scope: BODY })
        await page.locator(BODY).getByText(t.state.line).first().click({ clickCount: 3 })
        await until(page, 'the line to be selected', (line) => window.getSelection().toString().includes(line), t.state.line, 10_000)
        // The selection strip's Mark as opens the words a signal can be (HIGH-4).
        await click(page, 'Mark as', { exact: true, timeout: 10_000 })
        await page.getByRole('menuitem', { name: 'Decision', exact: true }).click({ timeout: 10_000 })
        await seeText(page, 'Marked as Decision', { timeout: 30_000 })
        await click(page, 'Open', { exact: true, timeout: 10_000 })
        t.state.markedOn = page
        // Open beside the page: the words it was marked on, and no status to answer where it is made.
        await until(page, 'the signal beside the page, as marked, with no Accept', () => {
          const text = document.body.innerText
          return text.includes('As marked') && !/\bAccept\b/.test(text)
        }, null, 30_000)
        await t.two.settled()
      },
    },
    {
      // Search finds every signal by its title, its row saying its word (HIGH-4).
      name: 'Leaf: Smoke Test 1 finds the signal by its title in search, saying Decision, and opens it',
      continues: true,
      async run(t) {
        // Smoke Test 1, in the same team, searches from Leaf's home in its own tab, as flow 10 does: Smoke Test 2's
        // page stays open and live for the delete (reloading it put the restore after Undo behind the run's held-back reads).
        const page = t.at(await t.one.open('leaf', '/'))
        await click(page, 'Search Leaf', { timeout: 60_000 })
        // The whole line, with its stamp: every run leaves its signal (Undo brings it back), and the first 40 characters
        // are the same in all of them, so search offered three older ones and not this run's (11 Dec).
        await page.getByRole('combobox', { name: /^Search Leaf/ }).fill(t.state.line)
        const row = page.getByRole('option').filter({ hasText: t.stamp }).filter({ hasText: 'Decision' }).first()
        await row.waitFor({ timeout: 60_000 }).catch(async () => {
          const offered = await page.getByRole('option').allInnerTexts().catch(() => [])
          throw new Error(`no signal row saying Decision; it offered: ${offered.map((o) => o.replace(/\n/g, ' · ')).slice(0, 6).join(' / ') || 'nothing'}`)
        })
        await row.click()
        await until(page, 'the signal beside its page', () => document.body.innerText.includes('As marked'), null, 60_000)
        // Smoke Test 1 deletes it from here once Smoke Test 2 has had their Undo (HIGH-9).
        t.state.oneSignal = page
        t.at(t.state.markedOn)
      },
    },
    {
      name: 'Leaf: Smoke Test 2 deletes the signal, and is offered Undo',
      // In a long session Undo's restore is not drawn until a reload (10 Dec): passes alone, fails in a full run.
      known: {
        addr: '30851:b38fd2687b17bbde2e8079577cba601936acfe1b731d2d2ba7cdef29a063db46:d10c4ba4-d7de-4f44-ac27-72da99d84b48',
        title: 'Undo after deleting a signal does not draw it again until the page is reloaded',
      },
      async run(t) {
        const page = t.state.markedOn
        await panelDelete(page)
        await seeText(page, 'Deleted “', { timeout: 30_000 })
        await noticeUndo(page)
        // Undone, it is drawn on the line again once the live read brings the restore back (Undo does not redraw at
        // once): a full run holds reads back up to ~40 s, so the live wait is flow 9's 60 s. The page is deleted at the end.
        const start = t.state.line.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        await page.getByRole('button', { name: new RegExp(`^Open ${start}`) }).first().waitFor({ state: 'attached', timeout: 60_000 })
        await t.two.settled()
      },
    },
    {
      // HIGH-9: someone else's delete tells whoever marked it.
      name: 'Leaf: Smoke Test 1 deletes Smoke Test 2\'s signal',
      async run(t) {
        const page = t.at(t.state.oneSignal)
        await page.reload()
        await until(page, 'the signal beside its page', () => document.body.innerText.includes('As marked'), null, 60_000)
        await panelDelete(page)
        await seeText(page, 'Deleted “', { timeout: 30_000 })
        await t.one.settled()
      },
    },
    {
      name: 'Peek: the page\'s row lights for Smoke Test 2, saying Smoke Test 1 deleted their Decision, and Restore brings it back',
      async run(t) {
        // The Desk lights the files a person keeps in Open work: Smoke Test 2 adds the page there first.
        const peek = t.at(await t.two.open('peek', `/document/${t.state.document.d}`))
        const add = peek.getByRole('button', { name: 'Add to Open work' })
        const kept = peek.getByRole('button', { name: 'In Open work' })
        await add.or(kept).first().waitFor({ timeout: 60_000 })
        if (await add.isVisible().catch(() => false)) await add.click()
        await kept.waitFor({ timeout: 30_000 })
        // In the app, not a reload: Open work is saved after the button shows it, and a reload can cut the save off.
        await peek.getByRole('link', { name: 'Desk', exact: true }).first().click()
        const row = peek.getByRole('link', { name: t.state.document.title }).first()
        await row.waitFor({ timeout: 60_000 })
        // The card opens on resting on the row; its line names who deleted it and its word.
        const line = peek.getByRole('link').filter({ hasText: 'deleted your Decision' }).first()
        // Rest on the row once, after it lights, and stay: leaving the card is seeing it (HIGH-9), and the line does not come
        // back. Resting before that, in turns of 5 s, left just as the card opened when Peek's read was slow (LFB-35).
        await until(peek, 'the page\'s row to light',
          (title) => [...document.querySelectorAll('a')].some((a) => a.textContent.includes(title) && a.parentElement.querySelector('[data-unread]')),
          t.state.document.title, 60_000)
        await row.hover()
        await line.waitFor({ timeout: 15_000 })
        await line.click()
        await click(peek, 'Restore', { exact: true, timeout: 30_000 })
        await until(peek, 'the Deleted notice to go once restored', () => !document.body.innerText.includes('Deleted by'), null, 30_000)
        // Back on the page: Smoke Test 2's Leaf, opened again, draws it on the line.
        const leaf = t.state.markedOn
        await leaf.reload()
        const start = t.state.line.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        await leaf.getByRole('button', { name: new RegExp(`^Open ${start}`) }).first().waitFor({ state: 'attached', timeout: 60_000 })
        await t.two.settled()
      },
    },
    {
      name: 'Leaf: opened again, the line and its comment are there',
      async run(t) {
        const page = t.at(await t.two.open('leaf', `/document/${t.state.document.d}`))
        await seeText(page, t.state.line, { timeout: 60_000, scope: BODY })
        await until(page, 'the comment, beside the page', ({ words, body }) =>
          document.body.innerText.includes(words) && !document.querySelector(body)?.innerText.includes(words),
        { words: t.state.blockComment, body: BODY }, 60_000)
        // On the line, not on the whole document: its card says what it is on ("On the paragraph", or the words quoted).
        await until(page, 'the comment\'s card to say it is on the line, not "On the whole document"',
          (line) => {
            const text = document.body.innerText
            return !text.includes('On the whole document') && (/On the paragraph/.test(text) || text.split(line).length - 1 >= 2)
          }, t.state.line, 30_000)
      },
    },
  ],
}
