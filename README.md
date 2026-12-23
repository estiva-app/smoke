# Smoke test

After every deploy, a change in one app that breaks the app next to it should be caught by a run on production, not
by Miky or Katerina. `/land` runs it after every deploy (below). This walks ten core flows in
Peek, Ship and Leaf (five next door, five in each app's own basics) as two test accounts of its own, Smoke Test 1 and
Smoke Test 2, in the QA team. It runs in a real browser and does what a person does.

```bash
npm ci
node run.mjs                     # all ten flows, about 10 minutes (617 s on 19 Nov)
node run.mjs --flow 2,4          # only some
node run.mjs --serve leaf=../leaf/dist   # serve a local build of one app to the test only, at its real address
```

It exits 0 when every step passed or is known, 1 when a step failed, and 2 when the run itself broke. Each run writes
`out/<time>/result.txt` and `result.json`. These name each app's version (`/version.json`), mark each step passed,
failed, known or skipped, and hold a screenshot of each failed step. They also give the run's time and relay
requests, any "busy" answer from the relay, and anything the run could not remove.

Each error report an app sent during the run (to Estiva ID's `/report`, which files it in Sentry) is listed as an
`error report:` line with its failure, reason and screen, followed by what that account did in the 15 s before it:
the pages it went to, each new page, and each request to the apps, the relay or Estiva ID that failed, with its
error. A report does not fail the run; it is the app's own word, and the lines say which request it was about.

## After a deploy

`/land` runs the whole test once the merged change is live, and puts the result on the pull request:

```bash
node run.mjs --expect leaf=<merge commit>          # waits until Leaf serves it (or later), then walks every flow
node post.mjs latest --pr estiva-app/leaf#140      # the result as a comment: versions, every step, failed screenshots
```

`--expect` takes `peek`, `ship`, `leaf` and `id`, comma-separated; it is the run's step 0, and the run does not start
(exit 2) when the commit is not served within 15 minutes. A relay change has no version here: `/land` waits for it
with its own `wait-live.sh relay`, then runs without `--expect`. Screenshots of failed steps go to the private
repository estiva-app/smoke-runs and the comment links them: they show production as the test accounts see it, the
company team's rooms included, so they never go anywhere public. `--note <file>` puts `/land`'s reading of a failure
at the top of the comment.

When a step fails, `/land` runs that flow again on the version before the change, served to the test only:

```bash
node run.mjs --flow 2 --serve leaf=$(node before.mjs leaf <merge commit>^)
```

`before.mjs <peek|ship|leaf> <commit> [--patch <file>]` builds that app at the commit with production's settings and
prints the build's folder. Sources and builds are kept in `~/.cache/estiva-smoke/`, so the same commit builds once.
Estiva ID and the relay cannot be served this way; for them the version before is the last run before the deploy.

## The ten flows

The flows are listed in [CORE-FLOWS.md](CORE-FLOWS.md), as a person sees them in each app, with the steps here that
walk each one and how a flow gets in or out. Each flow's file says, at its top, what a person sees today. A run's
titles carry a word of their own (`r` and six letters), since search matches the starts of words.

## The key the apps need

Peek, Ship and Leaf sign and decrypt on the person's device (PEEKS-6, PEEKS-7), so a browser signed in to Estiva ID
with no key open is sent, on the first app's open, to Estiva ID's Continue card, and one tap with a passkey opens it.
Nothing in the kit signs through Estiva ID either: `clean.mjs events` signs its relay reads and deletes in the
account's browser, by asking Estiva ID's signer page from a Ship tab as Ship does (`lib/signer.mjs`, PEEKS-8). The smoke accounts sign in with
the test login and have no passkey. A virtual passkey (Chromium's WebAuthn with PRF) cannot be exported into another
browser (its PRF secret does not travel), and Estiva ID cannot delete a passkey, so each account's browser keeps a
profile (`~/.cache/estiva-smoke/profile-smoke<n>`, and `-fresh` for flow 6's new browser) and the key is opened in it
once: `lib/passkey.mjs` enrols a virtual passkey and signs in with it the first time a profile has no key, then finds
the key there on every later run. A run clears the cookies and the apps' own storage of a profile first, so it still
starts as a person arriving with a sign-in only. Flow 6 signs out, which wipes the key, so it runs on a copy of its
profile, removed at the end, with a sign-in of its own. Three passkeys per account is the cost of the three profiles; a
deleted profile makes one more.

## What it keeps, and what it removes

The standing files live in the QA team and are listed in `standing.json`: the project "Smoke test", its issue, a Leaf
document, the topic (an initiative, in Peek's words), and a Peek team room. `setup.mjs` made them once, through the
apps.

A run makes one issue, one document, a few comments and two messages. It removes each of them at its end, as their
author. A removal that fails is printed under "Left behind". Ship's delete keeps an issue in the team's Issues ›
Archived › Deleted, where Restore can undo it. To remove what a stopped run left:

```bash
node clean.mjs issue <d> "<title>"
node clean.mjs document <d> "<title>"
node clean.mjs comment <n> <d> "<words>"
node clean.mjs events <n> "<words or event id>" --yes   # where no app can reach it any more
```

## Known bugs

A step can name an open bug (`known: { addr, title }`). While that issue is open in Ship, a failure of the step is
reported as **known**, with its link, and does not fail the run. Once the issue is closed, the step fails again. A
known step that passes says so, so the bug can be checked and closed.

## Proving it catches a break

To show that a step really catches its app breaking, build that app with the break and serve the build to the test only
(`--serve`). Everyone else keeps the live app. Checked on 19 Nov:

- **Leaf** at `main` with leaf#137 undone (`git revert bf02851`). The steps that fail are "the issue with no text opens
  in the editor" (flow 1), "the topic page lists the issue and the document" (flow 3) and "the comment arrives without
  reloading" (flow 4).
- **Peek** at `main` with `plants/peek-document-link.patch` applied (`git apply`): Peek stops recognising a Leaf
  document's link. It fails at "a message with the document's link draws the document by its title" (flow 2).
- **Peek** at `a2c1bb7` with `plants/peek-unread-dot.patch`: no row in the sidebar is ever unread. It fails at "the
  room turns unread for Smoke Test 1 without reloading" (flow 7).
- **Ship** at `7e3e219` with `plants/ship-status.patch`: choosing a status saves nothing. It fails at "opened again,
  the issue shows In Progress and the comment" (flow 8).
- **Leaf** at `6413522` with `plants/leaf-comment-place.patch`: a comment forgets the words it is on. It fails at
  "opened again, the line and its comment are there", its card saying "On the whole document" (flow 9).
- **Leaf** at `12572fb` with `plants/leaf-comment-not-sent.patch`: a comment is never sent, and nothing says so. It
  fails at "Smoke Test 2 comments on the line" (flow 9). Checked on 23 Dec.

Build a plant with `before.mjs`, which applies the patch and builds with production's settings (with `vite build`
alone, since a plant can leave an import unused), then serve it:

```bash
node run.mjs --flow 8 --serve ship=$(node before.mjs ship 7e3e219 --patch plants/ship-status.patch)
```

## The relay's limit

The relay allows each account about 300 requests a minute. Before each page open, the run waits until the account's
last minute leaves room (`PACE` in `lib/browser.mjs`), so it never meets a "busy" answer. The relay also allows each
account 50 socket messages in any 5 s; two page opens in a row went over it, so an open also waits until the last
one's burst has left that window (`WS_PACE`). Both count the account across every browser it has open. It uses its
own accounts, so a session using QA-1 at the same time does not count against it. The time it held back is in the
result. Two runs back to back share the relay's minute, which the second run cannot see: leave a minute between them.

When a write does meet the limit anyway, the app holds it, shows it as sent, and sends it again once the wait is over.
A step's `settled()` waits for such a write until the relay takes it (at most 80 s), not only for requests on their
way: on 8 Dec a second run on the same account left Leaf holding flow 9's comment, the next step reloaded the page,
and the comment was never stored (LFB-22).

## Accounts

`SMOKE1_EMAIL`, `SMOKE1_SECRET`, `SMOKE2_EMAIL` and `SMOKE2_SECRET` are read from the environment, or from
`~/.estiva-qa.env`. Sign-ins are kept in `~/.cache/estiva-smoke/` (mode 600). Estiva ID allows about one test sign-in
every 30 s.

`node explore.mjs <n> <app> <path> [--wait ms] [--click label] [--js expr] [--shot file]` opens a page as a smoke
account, for writing a new step.

## License

[Apache-2.0](LICENSE). Copyright 2026 Estiva.
