---
design: DESIGN-QCAP
implements: SPEC-0038
title: Quick Capture — Visual Design ("the intake slot")
type: design
status: draft   # awaiting SPEC-0033 gates: GATE 1 (AI-Detector / distinctiveness) + GATE 2 (KB-QD / flow coverage)
owners: [KB-Design-Lead, KB-Lead, Principal]
created: 2026-06-07
updated: 2026-06-08
related: [SPEC-0038, SPEC-0033, _design-system, SPEC-0013, SPEC-0032, SPEC-0034]
gates:
  ai-patterns: pending      # GATE 1 — KB-AI-Detector (distinctiveness) — the MOST-summoned surface; must not be a generic capture box
  qa-flow-coverage: pending # GATE 2 — KB-Quality-Driver (QCAP key flows: summon → type/paste → save → confirm → dismiss)
stage: Ingest
---

# Quick Capture — Visual Design ("the intake slot")

> Quick Capture opens from `⌥Space` or the menu bar. Its compact sheet uses the same
> Vellum surfaces as Capture. See [SPEC-0060](SPEC-0060-vellum-ux-v3.md) and
> [the v3 migration](vux-old-ui-retirement-523.md).

## 1. The concept — keyboard-first capture

Summon the sheet, type or paste a thought, and press `⏎`. A brief Sprout sweep and the
word `preserved` confirm the save before the sheet returns focus to the previous app.

## 2. Form & placement

- **Frameless panel.** The sheet fills the window, with no title bar or traffic lights.
- **Compact proportions.** The 520 × 200 px sheet keeps its controls visible while the field scrolls.
- **Anchored high-center.** Appears in the **upper third** of the focused screen (command-bar
  convention) — close to where the eye/menubar is, never centered like a blocking modal.
- **Edge.** A 1px `--hair` border surrounds the `--vellum` ground. A 2px `--sprout` line at
  the top shows that the sheet is listening.

## 3. The capture field

- **One autofocused field.** Use Spectral on Linen, with a hairline border and a Slate focus ring.
- **Labels.** A small Inter `Capture` label and a mono `⏎ save · ⇧⏎ newline · esc dismiss`
  hint keep the field prominent.
- **Clipboard pre-fill = a "loaded" state (QCAP-7).** When the sheet opens pre-filled from the
  clipboard, the prefilled text sits in the field with a **left `--hair` tick + a small
  `clipboard` tag** so it's legible that this is *loaded* material you can edit/clear, not text you
  typed. Clearing it (or typing) drops the tag. One gesture: summon → `⏎` saves the clipboard.
- **Submit is the keystroke, not a button.** `⏎` submits; the design is keyboard-first. A single
  **`ghost` Button** (`⏎ save`) appears at the trailing edge for discoverability/mouse users — ghost,
  not a filled primary, so the keystroke stays the protagonist. `⇧⏎` = newline.
- **Empty input creates nothing, and `⏎` is a frictionless cancel (no junk in the KB).** When the field
  is empty or whitespace-only: **no source is created** and **no save confirmation appears** (nothing was
  preserved, so the §5 confirm stays silent). `⏎` on an empty field is a **frictionless cancel** — it
  dismisses the sheet and restores focus, same as `Esc` (so `⏎` always means "I'm done here": it saves
  *and* dismisses when there's content, just dismisses when there isn't — one consistent keystroke). An
  accidental summon therefore never writes an empty source into the user's vault (KB-QD invariant, #249
  gate-2; implemented + tested in #251).

## 3a. The command bar — a pinned footer (QCAP-12)

The `⏎ save` button, shortcut hint and live status note stay on screen even when the
content overflows the compact window. The `.qcap-sheet` grid uses `auto 1fr auto` for
header, field and footer. Only the field shrinks (`min-height: 0`) and scrolls internally
(`overflow-y: auto`), keeping the command bar pinned.

- **A ruled footer, flat (no shadow).** The command bar gets a **1px `--hair` hairline along its TOP**
  (echoing the top Sprout hairline in §2), with the existing
  `8px` rhythm above it. When the field scrolls under it, the rule is the clean visual anchor — never a
  drop-shadow or a floating-toolbar treatment.
- **Save = confirm, Esc = cancel — both always reachable.** Keyboard-first stays the protagonist (`⏎`
  saves, `Esc` cancels), but their on-screen affordances (the ghost `⏎ save` button and the `esc dismiss`
  hint) are now **guaranteed visible** for mouse/discoverability users. The button keeps its WS2 disabled
  state on an empty field (§3). No new control — this is the existing `.qcap-row` promoted to a pinned,
  ruled footer.
- **Reduced-motion / contrast unaffected** — purely structural; the Sprout/Oxide/Viridian state treatments
  (§5) ride on the field rule exactly as before.

## 3b. Screenshot capture — an alternate intake source (QCAP-13)

A second way to *load the slot*: capture a screenshot straight into the field, alongside type / paste /
clipboard. Three modes — **Full screen · Region · Window** — map to the macOS `screencapture`
path **`-x` / `-i` / `-w`** respectively.

- **A spare icon-button cluster, not a toolbar.** Three **ghost icon-buttons** (`.qcap-shot`,
  icon-only) grouped at the **trailing edge of the `.qcap-head`** (next to the source tag) — thin,
  line glyphs (a full-frame rect → `-x`, a crop/region rect → `-i`, a window rect →
  `-w`), **never** a 📷/camera emoji or a filled "Capture" button. They're secondary to the field: muted
  `--stone` at rest, Viridian on hover and a Slate outline on focus.
- **Captured image = a "loaded" state, tagged by source.** A screenshot loads into the slot the same way
  clipboard/selection do (§3, QCAP-7): the field enters `is-loaded` with a **`screenshot` source tag** —
  the identical `.qcap-cliptag` + left `--hair` tick pattern as `clipboard` / `selection` (one consistent
  "this is loaded material" language). `⏎` saves it in one gesture.
- **Permission UX (QCAP-9).** When Screen Recording permission is missing, show a
  Viridian link to System Settings, matching the selection-capture action.
  Denied → **graceful degrade to paste-an-image** (the clipboard path still loads an image),
  never a dead end. Each button carries an explicit `aria-label` (`Capture full screen` / `Capture a
  region` / `Capture a window`) — icon-only buttons need an accessible name.
- **Scope note.** QCAP-13 brings **image-via-screenshot** into the QCAP slot (text · clipboard · selection
  · screenshot); arbitrary **file-drop / rich payloads remain RICHIN** (§9) — this is a bounded capture
  source, not a general attachment surface.

## 4. The menubar presence (always-there, quietly alive — QCAP-3)

- **Mark.** Use Vellum’s monochrome fractal-lattice glyph as a macOS template image.
  The system chooses the ink for the menu bar. The sheet and menu carry the status cues.
- **Menu.** The status readout precedes the actions. `Quick Capture` opens the same sheet as
  the shortcut. If selection capture needs permission, offer `Enable selection capture…`.
- **Window restore (QCAP-11).** Use the plain menu label **`Show Vellum`**.

## 5. Save confirmation (non-modal — QCAP-10)

- **Saved.** On `⏎` the field shows a single 220ms Sprout sweep and a brief Viridian
  `preserved` label.
- **Then it's gone.** The sheet **auto-dismisses ~350–500ms** after the acknowledge and **restores
  focus** to the prior app (QCAP-2). The whole confirm→dismiss is sub-second; you never wait.
- **Never a dialog/toast-with-a-button.** No "Saved ✓ [OK]", no center-screen toast card. The confirm
  is the Sprout sweep and the one-word Viridian label.
- **Failure (rare) is distinct & holds.** If preservation fails, the rule goes `--oxide` (border/
  glyph, text stays ink per the §2 contrast contract) with a held `couldn't save — ⏎ retry` — it does
  **not** auto-dismiss (the one case the sheet stays, so a lost capture is impossible to miss).

## 6. Color, type and motion

- **Color** — cream study by default, with the night-study option. Use `--ink` for text,
  `--stone` for hints and tags, `--hair` for structure and `--oxide` for a failed save.
- **Type** — Spectral for captured prose, Inter for labels and IBM Plex Mono for shortcuts.
- **Reduced motion** — replace the sweep with a static Sprout border. Keep the `preserved`
  label and the announcement.

## 7. Accessibility

- **Keyboard is the surface.** Autofocus into the field on summon; `⏎` save, `⇧⏎` newline, `Esc`
  cancel + **restore focus to the prior app** (QCAP-2). No pointer ever required.
- **Confirm is announced, not just lit.** The `preserved` / `couldn't save` state is an
  `aria-live="assertive"` region so a non-visual user hears the fire-and-forget result — the Sprout
  sweep is reinforcement, never the sole signal (color-independent, per DESIGN-4 / the §2 contract).
- **Focus** — use a Slate outline for screenshot actions and a visible ring on the field.
- **Menu bar** — provide status in the menu text and tooltip alongside the monochrome glyph.

## 8. Key flows covered (GATE 2 / KB-QD)

1. **Summon → type → save → gone** — `⌥Space` → autofocused field → type → `⏎` → Sprout sweep +
   `preserved` → auto-dismiss + focus restored. (QCAP-1/2/10)
2. **One-gesture clipboard capture** — `⌥Space` (sheet opens clipboard-loaded, tagged) → `⏎`. (QCAP-7)
3. **Cancel** — `⌥Space` → `Esc` → sheet gone, nothing saved, focus restored.
4. **Menubar entry** — click the menubar mark → same sheet; the mark shows capture is alive. (QCAP-3)
5. **Save failed** — the rare case: oxide rule + held `couldn't save — ⏎ retry`, no auto-dismiss. (QCAP-10)
6. **Degraded permission** — Settings link in the sheet; capture still works via menubar-click. (QCAP-9)
7. **Empty `⏎` = frictionless cancel** — `⌥Space` → `⏎` on an empty/whitespace field → no source, no
   acknowledge; the sheet dismisses + restores focus (same as `Esc`). §3. No empty source ever reaches
   the vault. (KB-QD #249 gate-2 invariant; impl/tested in #251)
8. **Overflowing capture, actions still reachable** — paste/type past the compact window → the field
   scrolls internally, the **command bar stays pinned** at the bottom; `⏎ save` / `esc dismiss` never
   scroll off. (QCAP-12, §3a)
9. **Screenshot → save** — click Region (or Full screen / Window) → `screencapture` → image loads as a
   tagged `screenshot` "loaded" state → `⏎` saves. (QCAP-13, §3b)
10. **Screen-Recording denied** — the screenshot cluster shows the **Viridian** link (Settings · Privacy ·
    Screen Recording) and **degrades to paste-an-image**; capture still works, never a dead end. (QCAP-13/9, §3b)

## 9. Out of scope (deferred to SPEC-0038 later slices / other specs)

- **Arbitrary file-drop / rich payloads** — RICHIN. QCAP's bounded intake sources are text · clipboard ·
  selection (Slice 2) · screenshot (QCAP-13, §3b); general attachment is out of scope here.
- **Windows/Linux surfaces** — Slice 3+; the visual language ports, the platform chrome differs.
- **Changes to the in-app Capture view** — covered by SPEC-0013.
- **Hotkey-config UI in Settings** (QCAP-6) — lives in the Settings surface; a conflict-warning
  affordance there reuses ConfirmInline/EditableField, designed when that surface is touched.

## 10. Open questions

- [ ] **Screen anchor** — upper-third of the *focused* display vs. anchored under the menubar item when
      menubar-summoned? (Lean: upper-third always, for hotkey-summon consistency; DEV/UX call.)
- [ ] **`preserved` dwell** — exact auto-dismiss delay (350–500ms) to tune so it reads as confirmed
      without ever feeling like a wait. (Settle at impl; KB-QD verifies it never blocks.)

## 11. Changelog

- 2026-06-07 — created (draft). Visual design for SPEC-0038 Quick Capture, authored **up front, in
  parallel** with DEV-1's Slice-1 plumbing (KB-Lead dispatch: QCAP's sheet is **net-new visual + the
  most-summoned surface** — must not drift into a generic capture box). Designs the three scoped
  elements — the **floating capture sheet** (frameless flat-ink "intake slot", hero EditableField,
  keyboard-first), the **menubar presence** (instrument mark + quiet-ember "alive"), and the **non-modal
  "saved" confirm** (the `--viz-ember` rule-sweep acknowledge + `--viz-patina` `preserved`, auto-dismiss;
  oxide-held on failure) — all on the `_design-system.md` instrument language. Awaiting GATE 1
  (AI-Detector) + GATE 2 (KB-QD). DEV-1 aligns the sheet to this; I classify at DEV-1's impl PR.
- 2026-06-07 — **GATE 2 (KB-QD) PASSED**; added the **empty-input no-op invariant** (§3/§8) per KB-QD's
  non-blocking gate-2 note: empty/whitespace `⏎` creates no source, fires no acknowledge, keeps the
  sheet open, and disables the save Button (WS2 disabled state) — so an accidental summon never writes
  an empty source into the vault. Awaiting GATE 1 (AI-Detector).
- 2026-06-08 — **WS4 visuals added (§3a/§3b — QCAP-12/13)** from the Principal deep-pass (PR #266),
  authored in parallel for DEV-1 to plumb after Slice 2 (#258). **§3a QCAP-12** — the command bar becomes
  a **sticky, ruled instrument footer** (field flexes + `min-height:0` + internal scroll; `.qcap-row`
  `flex:none` + a 1px `--viz-rule` top hairline) so `⏎ save` / `esc dismiss` never scroll off the compact
  window. **§3b QCAP-13** — **screenshot capture** (Full screen · Region · Window) as a spare ghost
  icon-button cluster in the head, loading a `screenshot`-tagged "loaded" state (same `.viz-chip` pattern
  as clipboard/selection); Screen-Recording denial reuses the **brass** denied-permission steer (NOT
  oxide; the locked `macos-permission.md §3/§6` semantic, ratified on #258) and **degrades to paste-an-
  image**. No new tokens/components — all blessed primitives. Net-new visual → **KB-Lead classify/gate**.
- 2026-06-08 — **folded in KB-Lead's WS4 file:line evidence:** §3a now cites the exact loci
  (`qcap.css:10` 100vh / `:71` row / `:32` field; `qcapSheet.ts:28/:31`; `quickCaptureElectron.ts:11-12`)
  and adopts the **grid `auto 1fr auto`** as the recommended footer structure (KB-Lead's steer); §3b maps
  Full/Region/Window → **`screencapture -x/-i/-w`** and cites the text-only payload (`qcapSheet.ts:76`);
  added the **QCAP-11** `Show KB-App` tray-restore label convention (§4, plumbing-only).
