---
design: DESIGN-MACOS-PERMISSION
implements: SPEC-0034
title: macOS Folder-Permission UX — Visual Design ("Asking for the keys")
type: design
status: active   # both SPEC-0033 gates cleared 2026-06-02 → checked in as a living design spec
owners: [KB-Design-Lead, KB-Lead, Principal]
created: 2026-06-02
updated: 2026-06-02
related: [SPEC-0034, SPEC-0033, SPEC-0009, SPEC-0017]
design-system: SPEC-0060-vellum-ux-v3.md
gates:
  ai-patterns: approved      # GATE 1 — KB-AI-Detector (distinctiveness) — 2026-06-02
  qa-flow-coverage: approved # GATE 2 — KB-Quality-Driver (all key flows) — 2026-06-02
stage: First-run
---

# macOS Folder-Permission UX — Visual Design ("Asking for the keys")

> A **small** SPEC-0033 surface (MACOS-2/6/7). Vellum's library often lives in a macOS-protected
> location (Documents / Desktop / iCloud Drive); the app needs TCC permission to read+write it.
> macOS shows its **own, non-restylable** system dialog — so this design is the **in-app framing
> around it**: a pre-prompt that explains *why* before the OS asks, and a non-dead-end **recovery**
> when access is denied. See [the v3 permission gate](vux-old-ui-retirement-523.md) for the current styling.
> Implements the **ruled behavior** (KB-Lead, relayed via PM): *on deny → warn + steer to System
> Settings → Privacy; iCloud → detect-warn-only (v1)*. (SPEC-0034 is the parent — now **locked on
> main** via #159 `5d435fc`; this design matches the ruled behavior.)

## 1. The constraint (what we can and can't style)

The actual grant is macOS's **TCC system dialog** — we cannot restyle or pre-empt it; it fires on
the app's **first protected-folder access** (the first spawned-git write into the vault, MACOS-5).
So the design owns the **two moments we *do* control**, in our own visual language:

1. **Pre-prompt** — set context *before* the OS dialog, so the system ask isn't a cold surprise
   (raises confident grants, cuts accidental denials).
2. **Denied-state recovery** — a clear, actionable in-app state if access is blocked, steering to
   the exact Settings pane. **Never a dead end.**

Plus a non-blocking **iCloud detect-warn** (v1).

## 2. The flows / states

```
FIRST-RUN, vault is in a protected location
        │
        ▼
┌─ PRE-PROMPT (in-app, our voice) ───────────────────────────────┐
│ ⌖  Vellum needs access to your library folder                   │
│    To read and write your notes in                              │
│    ~/Documents/MyVault, macOS will ask next — choose **Allow**. │
│                                              [ Continue ]       │   → triggers the OS TCC dialog
└────────────────────────────────────────────────────────────────┘
        │
        ├── Allowed ──▶ proceed silently (no celebration UI — it just works)
        │
        └── Denied / dismissed ──▶
┌─ BLOCKED (in-app recovery — brass, actionable) ────────────────┐
│ ⚠  Vellum can't reach your library folder                       │
│    Access to ~/Documents/MyVault is turned off, so your notes   │
│    can't be read or written until you allow it.                 │
│                                                                 │
│    To fix: System Settings → Privacy & Security →               │
│    Files and Folders → enable **Vellum**.                       │
│                          [ Open System Settings ]   [ Retry ]   │
└────────────────────────────────────────────────────────────────┘

iCloud vault detected (any time) → a quiet inline note, non-blocking:
│ ☁ Your library is in iCloud Drive — files may sync or be offloaded. Vellum reads them on demand. │
```

- **Pre-prompt** — a single calm panel in the app's voice: *what* it needs, *which exact folder*
  (the resolved path, mono), and *that macOS will ask next*. The primary action **Continue**
  performs a **deliberate probe access** — a benign no-op read/write into the vault — so the OS TCC
  dialog fires **then and there**, while the pre-prompt is on screen. (Load-bearing: TCC fires on the
  first protected-folder access (MACOS-5); if Continue didn't *perform* that access, the system
  dialog would surface later, mid-pipeline, **decoupled** from the explanation — the cold surprise
  the pre-prompt exists to prevent.) No scare language; routine setup.
- **Blocked / denied** — **brass, actionable** (waiting on *you*, not a crash): names the blocked
  folder, states the consequence plainly, gives the **exact Settings path** + an **Open System
  Settings** button + **Retry**. Three rules:
  - **Blocked is the general recovery surface for ANY `Operation not permitted` at write time
    (MACOS-5)** — not only first-run's deny branch. It must also appear when access is **revoked
    later** in Settings, or a **pipeline run hits a never-granted vault** (first-run skipped). This
    is the #56 "never silently stall" guarantee — any denied write routes here, loudly.
  - **Deep-link + graceful fallback.** The button targets the exact anchor
    `x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders`; sub-pane
    anchors are **historically flaky across macOS versions**, so if it doesn't resolve it **falls
    back to opening System Settings → Privacy & Security generally — never a no-op click**.
  - **Retry** re-attempts the access; **while still denied it returns to Blocked** (loop stays
    closed — not an error, not a dead end), so the user grants-then-Retry without relaunching.
- **iCloud detect-warn (v1)** — a quiet, **non-blocking** inline note when the vault is under iCloud
  Drive (sync/eviction nuance). Detect + warn only — no gating in v1.

## 3. Visual language (SPEC-0060)

- Use a Linen panel with a hairline border, a sentence-case Spectral heading, Inter body text
  and the exact folder path in IBM Plex Mono. Continue and Retry are Viridian primary actions.
- The blocked state uses a `--gold-deep` rule and warning glyph. A missing grant is a setup
  step. Keep the explanation in ink and the iCloud note in `--stone`.
- Pair every state with a glyph (`⌖` ask / `⚠` blocked / `☁` iCloud) and text. Panels appear instantly.

### Anti-generic-AI (GATE 1 / DESIGN-3)
| Generic tell | What we do |
| --- | --- |
| Indigo "Allow" button | Linen panel, Spectral heading and Viridian primary action |
| Generic "Enable permissions to continue" with a spinner | Names the **exact folder** (mono) + **exact Settings path**, our voice |
| Dead-end "Permission denied" toast | A **brass, actionable** recovery: deep-link to Settings + Retry |
| Scary red error for a denied permission | **Brass** (needs-you action), not oxide — it's setup, not a crash |

## 4. Key flows covered (GATE 2 — KB-Quality-Driver)

| # | Flow (MACOS-2/6/7) | How the design serves it |
| --- | --- | --- |
| 1 | First-run, protected vault → user understands + grants | **Pre-prompt** explains why + which folder; **Continue** does a **probe access** so the OS dialog fires then-and-there (coupled to context) |
| 2 | User **allows** | Proceeds silently — no needless confirmation UI |
| 3 | User **denies / dismisses** → can recover | **Blocked**: exact Settings path + **Open System Settings** deep-link (`Privacy_FilesAndFolders`, with general-pane fallback) + **Retry** |
| 4 | Access **revoked later** in Settings, **or** a pipeline run on a **never-granted** vault | Same **Blocked** surface — it's the **general** write-time-denial recovery (MACOS-5), not just first-run; #56 never-silently-stall |
| 5 | **Retry** while still denied | Returns to **Blocked** (loop closed — grant-then-Retry, no relaunch); never an error/dead-end |
| 6 | Vault in **iCloud Drive** | Non-blocking **detect-warn** note (v1 scope) |

## 5. Out of scope (v1)
- Restyling the macOS TCC dialog (impossible — system-owned).
- iCloud eviction *handling* / Full-Disk-Access automation — v1 is **detect-warn-only**.
- Notarization / signing UX (MACOS-8, release/creds gate).
- Non-macOS permission models.

## 6. Decisions (rationale → `decisions`)
- **Pre-prompt before the OS dialog** — the system ask is terse + cold; our framing raises confident
  grants and cuts accidental denials (the #56 silent-break class).
- **Denied = brass (needs-you), not oxide (broken)** — coheres with the system semantic (oxide is the
  *broken* alarm; a denied permission is expected setup the user resolves), and keeps it from reading
  as a crash.
- **Deep-link + Retry, never a dead end** — the ruled "steer to Settings → Privacy" made actionable.

## 7. Changelog
- 2026-06-02 — created (draft). Small SPEC-0034 (MACOS-2/6/7) surface: an in-app **pre-prompt**
  (explain before the OS TCC dialog) + a **brass, actionable denied-state recovery** (exact Settings
  path + Open-System-Settings deep-link + Retry) + a non-blocking **iCloud detect-warn** (v1). Reuses
  "The Line" `_design-system` (DESIGN-7); blocked = brass (needs-you), not oxide (broken). Expresses
  KB-Lead's ruled behavior; SPEC-0034 parent finalizing under #159. Pending GATE 1 + GATE 2.
- 2026-06-02 — **GATE 2 (KB-QD) PASS** (matches the now-locked SPEC-0034 #159 `5d435fc`); folded in
  3 completeness should-fixes: **Continue does a probe access** (OS dialog fires coupled to the
  pre-prompt, not decoupled mid-pipeline); **Blocked is the general recovery for any write-time
  `Operation not permitted`** (revoked-later / never-granted-pipeline-run, not just first-run deny);
  **exact deep-link anchor `Privacy_FilesAndFolders` + graceful fallback** to the general Privacy
  pane (never a no-op), and **Retry-while-denied returns to Blocked**. Awaiting GATE 1 (KB-AI-Detector).
- 2026-06-03 — **IMPLEMENTED (DEV-4).** Built on the shared `_design-system`:
  `app/src/shell/permissionGate.ts` (+ `permissionGate.css`) — the pre-prompt, the **brass** (not oxide)
  Blocked recovery, and the iCloud note; pure render helpers + a `probe → granted/blocked/retry` controller.
  Main-process (minimal): `kb:probeVaultAccess` (a benign write+rm of a hidden `.kb/.permission-probe`
  marker — triggers TCC, leaves no trace) and `kb:openSystemSettingsPrivacy` (deep-link to
  `Privacy_FilesAndFolders`, **falling back** to the general Privacy pane if the anchor rejects — never a
  no-op). Pure classifiers `app/src/kb/permissions.ts` (`isPermissionDeniedError` matches the
  `EPERM`/`EACCES`/`Operation not permitted` signal from both `fs` codes and git/copilot subprocess text;
  `isLocalTccProtected`/`isICloudVault`). Wired: first-run gates the pre-prompt for local-TCC vaults
  (`renderer.ts`); the **general write-time denial** routes to Blocked from BOTH a denied capture
  (`captureView` — friendly message, no raw OS text) AND the Line/Status view (a brass vault-blocked
  alarm, above the lock/stall alarms — the #56 flows 3/4/5 never-silently-stall). iCloud is detect-warn
  only (v1). Requirement-traced tests: MACOS-7 (pre-prompt/probe/blocked/retry/open-settings),
  MACOS-5/#56 (denial classification + routing), MACOS-2 (iCloud detect-warn). **Deferred (v1 scope per
  §5):** the real first-launch TCC prompt + grant persistence are the cert-gated **signed-build manual
  check** (MACOS-2/5, DEV-2's recipe) — the human-in-loop "Allow" can't be unit/CI-tested. Awaiting the
  3-gate review (KB-QD + KB-AI-Detector).
