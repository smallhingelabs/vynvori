# M6a mock Studio: founder checklists (step SM9)

**Prepared 2026-12-06 against `main` @ `3d8a871`. Nothing in this document has been executed.** It is the founder-only part of M6a closure, the human companion of [M6a-Evidence.md](M6a-Evidence.md). It approves nothing, changes no flag and sets no value. Nothing here is evidence until the founder runs it and keeps the result.

Conventions:

- `NOT_RUN` means no execution evidence exists. Nothing in this file is evidence.
- Every box is unticked on purpose: the founder ticks them in his own copy, outside the repository. Never commit a screenshot that shows the Studio without its first lines (the simulation frame), a credential, or customer data.
- What you are testing is **typed mock acceptance of Design Release 1.1**: a synthetic Studio with house art, fixtures and no money. A pass here is not production or backend acceptance, and the founder's visual approval is separate from backend acceptance (CF-31).
- The mock is local only. **Never set `M6A_STUDIO_MOCK` on a deployment.** It cannot open on Vercel or on a host that sets the second marker, but do not rely on that.

## 0. Start the mock locally

The mock opens only when the switch is exactly `true`, the host is not a deployment and the second off-switch marker is absent. Run these on your own machine, from the repository root, after `npm ci`.

macOS, Linux or Git Bash:

```
M6A_STUDIO_MOCK=true npm run dev:web
```

Windows PowerShell:

```
$env:M6A_STUDIO_MOCK = "true"; npm run dev:web
```

Then open `http://localhost:3000/studio` in **Chrome or Firefox**. The mock's session cookies use the `__Host-` prefix and are stored over `http://localhost` in Chromium and Firefox. WebKit (Safari) refuses them over plain http, so a Safari run needs the https harness that CI uses and is not a founder step.

For the second brand run the same command with the brand set (`BRAND=memeskins`, same shell syntax) and the same walkthrough.

To prove the mock is **closed** the way a deployment sees it, start the app with no switch (`npm run dev:web`) and open `/studio/guide`: it must show the same not-found page as any unknown path. Then set `M6A_STUDIO_MOCK_DEPLOYED` (any value, even empty) together with the switch: it must be closed again, because that marker is the off-switch for hosts that are not Vercel. Set the marker on every non-Vercel deployment; local runs and CI never set it.

Stop the dev server with Ctrl+C. The in-memory state is gone when the process stops.

## 1. Walkthrough (about 30 minutes)

Do this at a desktop width, then at a phone width (320 and 390 pixels) with the browser's text zoom at 200%, then with reduced motion on in the operating system, then once with the keyboard only.

- [ ] Every Studio screen shows the simulation frame ("Simulation") at the top, on desktop and on a phone. Nothing reads like a real purchase.
- [ ] Guide Me and Create Freely each end in one brief, then in the plan review with exactly three directions.
- [ ] Plan approval, then the free preview, then the package quote (the preview does not reduce the package).
- [ ] Insufficient credits keeps the authorize control disabled and says why; a stale tab is refused in words.
- [ ] Concepts go from 0 of 3 to 3 of 3 only when you press "Advance simulation". Nothing moves by itself.
- [ ] A slot that ends under review keeps its hold, opens a case and is never retried.
- [ ] Included refinements can be started, skipped and restored; a used slot stays used.
- [ ] The final quote shows the unused-slot disclosure **before** consent, and consent is required.
- [ ] An unknown final is reported as not confirmed and is not offered for use.
- [ ] A saved final can be used and reported, and the history keeps every version.
- [ ] A page reload during every running stage shows the same operations and starts nothing new.
- [ ] No page shows a currency symbol, a currency code or a money amount.
- [ ] No image says "generated"; house art is captioned as a sample.
- [ ] Keyboard only: Guide Me to the first approval works, focus follows the new heading, and nothing traps focus.

Record: browser and version, brand, width, and which box failed with a screenshot that includes the frame.

## 2. Screen-reader pass on the Studio (like B4)

NOT_RUN. Use the screen reader you normally test with (NVDA, VoiceOver or TalkBack) against the screens reached in section 1. For each screen check:

- [ ] The page title and the main heading say where you are, and focus moves to the new heading after a screen change.
- [ ] The simulation frame is read first and cannot be dismissed.
- [ ] Every control has a name that says what it does; disabled controls say why they are disabled.
- [ ] Errors are associated with their field and announced once. Progress is announced without spam while concepts advance.
- [ ] Concept cards read as three independent items with an accurate count ("1 of 3 delivered").
- [ ] The quote, the rights text and the closure disclosure are read in order, and nothing important sits only in an image.
- [ ] The history is navigable as a list.

Record: the screen reader, browser, brand and each finding. The automatic axe scans in CI do not replace this pass.

## 3. Copy-placeholder review

Every disclosure, consent text, rights notice, closure notice and expiry or forfeiture wording in the mock is a **placeholder** whose version reads `mock-terms-not-approved`. No wording here has been approved by the founder or by a lawyer, and no legal entity, price, limit or expiry has been invented.

- [ ] Read each placeholder on the quote, the final quote, the rights acknowledgement and the case screens, and list the ones that must be rewritten before M6b.
- [ ] Confirm which brand-specific headings and Guide Me niche labels are acceptable for memeskins.
- [ ] Confirm that nothing says or implies that credits work across brands (question Q6): the mock wallet is a fixture.

Output: a list of wording owed, kept outside the repository, for the M6b plan.

## 4. Decisions owed

| Decision | What it unlocks | Default if you say nothing |
|---|---|---|
| **Durable adapter (Q4).** Do you want a hosted walkthrough of the Studio? | A durable Studio store (a new journal, an advisory-lock key and an ADR, all coordinator-allocated) so a walkthrough is consistent across server instances. | None. The mock stays local and CI only and no deployment gets `M6A_STUDIO_MOCK`. |
| **CF-13, same-slot retry** after a verified zero-charge failure. | A retry command under a fresh consent, a new key and a new operation id. | Safe behaviour: the support-case path. |
| **CF-20, brief edit after purchase.** | A post-purchase new-plan branch. | Refused with `WRONG_STAGE`. |
| **Where the new types live (Q5).** | Promotion of the app-local `mock-studio.*` types into the contracts package when M6b starts. | App-local until M6b. |
| **ACC rows.** Whether to accept the proposed effects in [M6a-Evidence.md](M6a-Evidence.md) section 7 once CI evidence is cited. | The coordinator edits the matrix in a coordinator-owned PR. | No row moves. |

## 5. What this does not do

It does not approve M6a. M6a stays "local mock closure, not PASSED" until you decide, with the evidence record and your own walkthrough in hand. It does not set a flag, add a credential, touch cloud infrastructure or deploy anything.
