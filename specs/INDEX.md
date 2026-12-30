# Vellum Behavior Specifications

| # | Domain | Feature File | Runtime Scope | Status |
|---|---|---|---|---|
| 01 | Auth, Identity & Privacy | `specs/behavior/01-auth-and-privacy.feature` | core, azure-store, mcp-server | **Bound (PR #1)** |
| 02 | Source Ingest & Immutable Files | `specs/behavior/02-source-ingest-and-files.feature` | core, azure-store, mcp-server | **Bound (PR #2)** |
| 03 | Indexing & Hybrid Extraction | `specs/behavior/03-indexing-and-hybrid-extraction.feature` | core, azure-store | **Bound (PR #2)** |
| 04 | Search, Ranking & Aliases | `specs/behavior/04-search-ranking-and-aliases.feature` | core, azure-store, mcp-server | **Bound (PR #3)** |
| 05 | Citations, Evidence & Graph | `specs/behavior/05-citations-evidence-and-graph.feature` | core, azure-store, mcp-server | **Bound (PR #3)** |
| 06 | Work Queue & OCR Lifecycle | `specs/behavior/06-work-queue-and-ocr-lifecycle.feature` | core, azure-store, mcp-server | **Bound (PR #4)** |
| 07 | Directives, Reviews & Contradictions | `specs/behavior/07-directives-reviews-and-contradictions.feature` | core, azure-store, mcp-server | **Bound (PR #4)** |
| 08 | MCP & HTTP API Contracts | `specs/behavior/08-mcp-and-http-contracts.feature` | mcp-server | **Bound (PR #5)** |
| 09 | Audit Trail, Change Feeds & Maintenance | `specs/behavior/09-audit-changes-and-maintenance.feature` | core, azure-store, mcp-server | **Bound (PR #5)** |
| 10 | Human Viewer UX & Recovery | `specs/behavior/10-viewer-ux-and-recovery.feature` | web | **Bound (PR #6)** |

## Authoring Rules

- Describe observable behavior in plain user, operator, or agent language.
- Keep UI selectors, CSS classes, internal function, class, or file names, and Cucumber regexes out of features.
- Bind every scenario to native Vitest tests against real Vellum implementations. Unbound steps must fail the suite.
- Fix bugs exposed by behavior specs in production code and keep the regression coverage. Record ambiguous expectations as numbered questions for product review.

## Legacy Desktop Living Specs

The desktop app's living specs were removed from `main` along with the app. They
are archived at the git tag `desktop-app-final`, where `specs/INDEX.md` holds the
full registry.
