---
design: DESIGN-RESEARCHERS
implements: SPEC-0028
title: Researchers / Manage view — Visual Design ("The Field Desk")
type: design
status: active   # both SPEC-0033 gates cleared 2026-06-02 → checked in as a living design spec
owners: [KB-Design-Lead, KB-Lead, Principal]
created: 2026-06-02
updated: 2026-06-02
related: [SPEC-0028, SPEC-0033, SPEC-0027, SPEC-0017]
design-system: SPEC-0060-vellum-ux-v3.md
gates:
  ai-patterns: approved      # GATE 1 — KB-AI-Detector (distinctiveness) — 2026-06-02, no rejections
  qa-flow-coverage: approved # GATE 2 — KB-Quality-Driver (all key flows) — 2026-06-02
stage: Cross-cutting
---

# Researchers / Manage view — Visual Design ("The Field Desk")

> The Field Desk describes how to configure and run researchers. Vellum presents them as
> cards in Agents. See [SPEC-0060](SPEC-0060-vellum-ux-v3.md) for shared visual roles.

## 1. The concept — a field desk of dispatchable agents

Researchers bring back cited material from the web, a codebase or work tools.

1. **Clearance.** Show how far data can travel (RESEARCH-8). The enabled card and dot use
   Viridian for local-only, Gold for the tenant and deep gold for public web.
2. **Brief → dispatch → report.** A researcher reads as standing orders (the instructions box) + a
   **Run** that *dispatches* and comes back with a **report** — "brought back 2 cited sources" /
   "nothing new this pass" / "couldn't run". Not a button that prints a gray string.
3. **Armed vs at-rest.** A paused researcher uses a neutral indicator. Keep the state label
   visible alongside the dot.

### Distinctive elements (GATE 1 / DESIGN-3)

| Generic AI-app tell | What we do instead |
| --- | --- |
| Unlabelled status colours | A labelled clearance scale and an Oxide marker for failure |
| One typeface everywhere | Spectral names, Inter controls and IBM Plex Mono counts and timestamps |
| **Bare `<select>` dropdowns** for source + egress (today's exact pain) | Source = **named kind** w/ glyph; egress = a **clearance ladder** (3 lit rungs), not an enum picker |
| Chat bubble / "ask the assistant" framing | A field desk — briefs + dispatch + reports |
| A spinner + a gray "no new finding" string for every outcome | A typed **report line**: found (Viridian) / nothing (calm muted) / failed (oxide) — visually distinct |

## 2. Structure & layout

Use a responsive grid of researcher cards and a row of named template tiles. The original
wireframe below illustrates the grouping of controls.

```
┌ RESEARCHERS ──────────────────────────────────────────────────────────────┐
│ Agents that reach outside your KB and bring back cited sources.             │
│                                                                             │
│ ┌── web-1 ─────────────────────────────────────────────  ◉ ENABLED ──┐     │
│ │ ◇ PUBLIC WEB        clearance ▸ local ░  internal ░  ●PUBLIC▓        │     │  ← named kind + clearance ladder
│ │ STANDING ORDERS                                                      │     │
│ │ ┌─────────────────────────────────────────────────────────────────┐ │     │
│ │ │ Prior art + press releases on quantum error-correction; prefer  │ │     │  ← instructions = agent orders
│ │ │ arxiv.org and vendor blogs from the last 12 months.             │ │     │
│ │ └─────────────────────────────────────────────────────────────────┘ │     │
│ │ scope quantum-computing     schedule Daily ▾    autonomy Guarded ▾   │     │  ← config (named, compact)
│ │ ─────────────────────────────────────────────────────────────────── │     │
│ │ last dispatch 2h ago · brought back 2 cited sources        [ ▷ RUN ] │     │  ← brief→dispatch→report
│ └──────────────────────────────────────────────────────────────────────┘     │
│                                                                             │
│ ┌── code-1 ────────────────────────────────────────────  ○ PAUSED ───┐     │
│ │ ◆ LOCAL REPOSITORY  clearance ▸ ●LOCAL▓  internal ░  public ░       │     │
│ │ repo /Users/…/KB-App          PRs masra91/KB-App (read-only)        │     │  ← template-specific, labeled
│ │ … (standing orders, config, report as above) …                     │     │
│ └──────────────────────────────────────────────────────────────────────┘     │
│                                                                             │
│ DISPATCH A NEW RESEARCHER                                                   │
│   [ ◇ Public Web ]  [ ◆ Local Repository ]  [ ▣ WorkIQ/M365 ]  [ ＋ Custom ]│  ← named tiles, not a <select>
└─────────────────────────────────────────────────────────────────────────────┘
```

- **Researcher card** — header with name and enabled or paused indicator, then the named
  kind, clearance ladder, standing orders, configuration and dispatch/report footer.
- **Clearance ladder** — three rungs `local · internal · public`, the active one filled in its
  temperature color, the others ghosted. Changing it *narrows* freely; *widening* (toward public)
  triggers the confirm (RESEARCH-8 risky change). Replaces the egress dropdown with a legible
  exposure scale — the security posture is now spatial, not buried in an enum.
- **Named kind** — `◇ Public Web` / `◆ Local Repository` / `▣ WorkIQ/M365` / `＋ Custom`
  (RESEARCH-17 short labels), glyph-coded; the long description is helper text on first add, not
  permanent clutter.
- **Template-specific fields** — labeled inline under the kind: Code → `repo` + `PRs (read-only)`;
  M365 → `tenant`. Clearly captioned, not loose inputs.
- **`EFFORT` field — editable per-pass work-intensity** (`maxToolCalls`, RESEARCH-15/17). An
  **editable** numeric in the **config line** (with scope/schedule/autonomy) — signage label
  `EFFORT`, value in **tabular mono**, unit caption `calls / pass`. **Effort is a different axis from
  reach**: it's *how hard the researcher works per pass*, NOT how far its data travels — so it lives
  with the steering config, **away from the clearance ladder**, in **neutral `--viz-ink`** (never the
  clearance-temperature hues, which mean egress). It's **steering, non-risky** → saved like
  scope/schedule, **no consequence-confirm** (unlike enable / →autonomous / widen-clearance). Reads
  as an instrument dial you turn up (the Principal raises it past the default).
- **Reach readout** — a compact, always-visible line under the clearance ladder showing **what this
  researcher may reach**: the **MCP / tool allowlist** (e.g. `tools: web.search · web.fetch`) + the
  depth limit, tabular/mono. (The numeric *budget* it used to show is now the editable `EFFORT`
  field above; the allowlist stays a read-only readout — its *editor* is deferred, §10.) The
  **posture is always legible** — you can see what a researcher may reach without opening anything
  (KB-QD GATE-2 ask; RESEARCH-15).
- **Add = named tiles** — the four templates as selectable tiles (glyph + label), each creating a
  **disarmed** researcher (safe; enabling later is the gated step). No `<select>`.

**Responsive:** cards stack; the config line wraps below the standing-orders box; the clearance
ladder stays inline (it's small). Nothing hidden.

## 3. Color & theme

| Egress tier (RESEARCH-8) | Armed card and dot | Scope |
| --- | --- | --- |
| `local-only` | `--viridian` | This machine |
| `internal-tenant` | `--gold` | Your organization |
| `public-web` | `--gold-deep` | Open internet |

The shared WS2 segmented control retains its original clearance swatches. Use the card and
dot colours above for current exposure cues. Reserve Ember for open decisions.
Report markers use Viridian for a finding, Stone for no new material and Oxide for a failed
run. Keep the reason in ink.

## 4. Typography

Use the bundled Vellum faces. Spectral carries researcher names, Inter labels and instructions,
and IBM Plex Mono counts, timestamps and budgets.

## 5. Motion

- **Arm/disarm** — the card and indicator show the change in clearance colour.
- **Dispatch** — while a run is in flight the Run control pulses Sprout and shows its busy label.
- **Odometer** — the citation count in a report ticks to its value (tabular figures).
- **Calm idle / reduced-motion / performance** — per SPEC-0060: at rest nothing moves;
  `prefers-reduced-motion` makes every transition instant (arm = snap, dispatch = static label,
  count = snap) with full functional parity; transform/opacity only.

## 6. Component anatomy

- **Researcher card** — a Linen surface with a hairline border and Slate focus rings.
- **Armed indicator** — pair the state label with the clearance dot or a neutral paused dot.
- **Clearance ladder** — 3 rungs, active filled in temperature color; widening confirms.
- **Standing-orders box** — captioned `STANDING ORDERS`, a generous Inter textarea, template-
  aware placeholder ("Prior art on…" / "Answer questions about this repo…" / "Updates in my mail…").
  Saved on an explicit **Save** (steering, not risky — no confirm); a blank save keeps the prior
  value (backend guard, already shipped).
- **Config line** — `scope` (text), `schedule` + `autonomy` as **compact labeled selectors** (named
  values: Off/Hourly/Daily…, Guarded/Autonomous — not bare enums). Autonomy→Autonomous confirms.
- **Dispatch/report footer** — `last dispatch <ago> · <report>` + the **Run** control. The report is
  typed and color-coded:
  - **found** → "brought back N cited sources" (Viridian, N tabular). Links to the cited sources.
  - **nothing** → "nothing new this pass" (calm muted — a *valid* outcome, never styled as error).
  - **failed** → "couldn't run — <reason>" (**oxide**, needs attention). Visually distinct from
    nothing — this is the design half of the #160 fix (failed must not masquerade as empty).
  - **escalation** (RESEARCH-11 depth cap → Review) → "paused — needs your OK to continue" (brass,
    actionable), linking to Reviews.
- **Add tiles** — four named template tiles; selecting one + an id creates a disarmed researcher.
- **Confirm affordance** — risky changes (enable / →autonomous / widen clearance) reveal an inline
  confirm worded as the consequence ("It will reach Public web on its Daily schedule"), not a generic
  "Are you sure". Single-flight.

### Implementation guardrails — config surfaces drift hardest (GATE-1 watch-items)

Use the shared controls and preserve the following interaction details.

- **The clearance ladder is a real spatial component, NOT a restyled `<select>`/dropdown.** The
  whole distinctiveness rests on it being a 3-rung exposure scale read at a glance; collapsing it to
  a styled native picker defeats the design.
- **`schedule` / `autonomy` selectors and the add-tiles are custom instrument components, not bare
  native `<select>` or a UI-kit `Select`.** The anti-tell table rejects dropdowns for source+egress;
  carry that intent down to these lower-stakes controls so native chrome doesn't leak back in.
- **Card styling** follows Vellum v3. Keep the armed toggle and the exposure label visible.

## 7. Key user flows covered (GATE 2 — KB-Quality-Driver)

| # | Flow (SPEC-0028 §6 / RESEARCH-15/17) | How the design serves it |
| --- | --- | --- |
| 1 | **Add a researcher** — pick a template → configure → enable | Named **template tiles** → a new **disarmed** strip appears → brief it → arm (confirm) |
| 2 | **Configure** prompt / scope / egress / schedule / autonomy / **effort** (+ template fields) | Standing-orders box + config line (incl. editable **`EFFORT`** numeric) + **clearance ladder** + labeled template fields (repo/PRs/tenant) |
| 3 | **Enable / disable** (risky — starts egress) | Armed indicator + clearance-color rail; enable/→autonomous/widen-clearance reveal the consequence-worded confirm |
| 4 | **Run now → result** | **Run** dispatches (Sprout pulse) → typed **report**: found / nothing / **failed (oxide, distinct)** / escalation |
| 5 | **See last-run + findings/citations + escalations** | Report footer: `last dispatch <ago>` + cited-source count (links out) + escalation state (RESEARCH-15) |

Plus the distinct identity (DESIGN-3) and design-system coherence with Vellum v3 (DESIGN-7).

## 8. Requirements traceability

| Req | Where served |
| --- | --- |
| RESEARCH-15 manage view: add / configure / enable / run-now / last-run + escalations | §2 strip + add tiles, §6, §7 |
| RESEARCH-17 instructions box + scope + short template labels + egress as named choice | §6 standing-orders, §2 named kind + clearance ladder |
| RESEARCH-8 egress gated per tier (legible exposure) | §3 clearance-temperature + §2 ladder |
| RESEARCH-11 escalation on depth cap → Review | §6 report "paused — needs your OK" |
| DESIGN-2 authored: structure/color/type/motion/language | §§2–6 |
| DESIGN-3 distinct, not generic-AI | §1 concept + anti-tell table |
| DESIGN-5 checked in as a living design spec | this file |
| DESIGN-7 coherent design system across surfaces | uses Vellum tokens/type/motion (§§3–6) |

## 9. Data dependencies / notes for the implementer

Binds to the shipped `ResearcherView` (`researchersPanel.ts`) — id, template, label, prompt, scope,
egressTier, enabled, schedule, posture, topics, `lastRun {ts, eventType, what, citations, sourceId}`,
+ template config (repoPath, prRepo, tenantId). Two notes:

1. **Failed≠empty report (§6).** `runResearcherNow` already returns `{reason}` on failure vs
   `{sourceIds}` on success (empty array = nothing-new), so the three report states are
   distinguishable in today's data. The design *requires* they render distinctly (oxide vs calm).
   **This is the UI half of #160** — the backend half (stop swallowing the packaged-app cliPath
   failure as `found:false`) must land so a real failure actually arrives as `{reason}`, not a
   silent empty. Flagging the dependency, not duplicating the fix.
2. **Escalation state (RESEARCH-11/15).** Surfacing "paused — needs your OK to continue" needs the
   last-run/researcher state to carry an escalation flag (a depth-cap → Review event). Confirm the
   `lastRun.eventType` / a researcher status exposes this; if not, it's a small view-model addition
   (like SPEC-0032's §9 deps). Confirm with DEV-3/DEV-5 (RESEARCH owners) at impl time.

## 10. Out of scope

- The researcher **runtime / dispatch / egress enforcement** — SPEC-0028 backend; this is the
  manage surface only.
- **MCP-allowlist *editor*** — RESEARCH-15 lists budget + MCP config. **Budget is now editable in v1**
  (the `EFFORT`/`maxToolCalls` field, §6 — Principal's RESEARCH-17 quality fix); the **MCP/tool
  allowlist** stays a **read-only readout** in v1 (its editor is the follow-on within the same
  language). **Tracked against RESEARCH-15** so "manage view" isn't later read as fully complete
  (KB-QD GATE-2 note).
- The **#160 backend fix** (cliPath + stop-swallowing) — a dev mission; this spec only requires the
  failed-state be visually distinct.

## 11. Decisions (rationale → `decisions`)

- **Egress tier = clearance temperature** (patina/brass/ember) — turns the worst dropdown into the
  surface's most legible, distinctive element, and reuses The Line's heat metaphor.
- **Source kind as named tiles + glyph, not a `<select>`** — directly answers the Principal's steer
  (Public Web · WorkIQ/M365 · Local Repository · Custom as clear choices).
- **Reuse The Line's tokens/type/motion rather than invent a second language** — DESIGN-7 coherence;
  a shared `specs/design/_design-system.md` should be factored out once a 3rd surface lands (noting
  it now so the duplication is intentional, not drift).
- **Typed, color-coded report (found/nothing/failed/escalation)** — makes "Run now" read like a
  product and makes failure legible (supports #160).

## 12. Changelog

- 2026-06-02 — created (draft). Visual design for the SPEC-0028 Researchers / Manage view:
  **"The Field Desk"** — researcher strips on a ruled spine, **egress tier = clearance temperature**
  (patina/brass/ember) replacing the egress dropdown, source **kind as named glyph-tiles**, a
  framed **standing-orders** instructions box, and a typed **brief→dispatch→report** loop
  (found/nothing/**failed-oxide**/escalation) that makes failure distinct from empty (UI half of
  #160). Reuses "The Line" tokens/type/motion (DESIGN-7). Flags 2 impl notes (the #160 backend half;
  escalation-state exposure). Pending GATE 1 (KB-AI-Detector) + GATE 2 (KB-QD).
- 2026-06-02 — **GATE 1 (KB-AI-Detector) APPROVED**, no rejections. Folded in the 3 config-surface
  implementation watch-items as explicit §6 guardrails: the clearance ladder must be a real spatial
  component (not a restyled `<select>`); schedule/autonomy/add-tiles must be custom instrument
  components (not native/UI-kit selects); no UI-kit Card/Paper/Switch/rounded/shadow on strips.
  Awaiting GATE 2 (KB-QD, flow coverage).
- 2026-06-02 — **GATE 2 (KB-Quality-Driver, flow-coverage) PASS** — all 5 flows covered; the
  disarmed-default + consequence-worded confirm + failed-distinct trio rated a genuinely safe
  egress-control surface. Folded in KB-QD's one note: added an always-visible **reach readout**
  (current budget + MCP allowlist) to the strip (§2/§6) so a researcher's reach is legible even
  before the editor lands; clarified §10 that the readout ships in v1 (only the editor defers),
  tracked against RESEARCH-15. **Both gates GREEN → status `active`, checked in.**
- 2026-06-03 — **`EFFORT` field now editable** (Principal's RESEARCH-17 quality fix, PM design-confirm
  — not a re-gate): `maxToolCalls` becomes an editable per-pass work-intensity numeric in the config
  line (signage `EFFORT`, tabular mono, `calls / pass`), neutral ink + **away from the clearance
  ladder** so effort (work-intensity) is never misread as reach/egress (safety); steering/non-risky,
  no confirm. The reach readout keeps the read-only MCP/tool allowlist; §10 updated (only the MCP
  editor remains deferred). §6/§7/§10 updated.
