# Vellum

Vellum stores immutable sources and maintains a rebuildable knowledge graph derived
from them. External agents claim work from a transactional queue and submit
proposed updates for deterministic validation and commit. The service makes zero
LLM or other model calls.

## Repository map

- `packages/mcp-server` authenticates MCP and Viewer REST requests and routes them
  to the service's space store. It also serves the built Viewer.
- `packages/core` defines the domain and store contracts, validation, search, and
  the local `InMemorySpaceStore`.
- `packages/azure-store` implements `AzureSpaceStore` on Azure Table and Blob
  Storage.
- `packages/web` is the Human Viewer. It calls the server's REST API.
- `packages/eval` contains the evaluation harness and exercises the service via MCP.
- `infra/` contains local startup and Azure deployment configuration.

`InMemorySpaceStore` and `AzureSpaceStore` must behave identically. Prove parity
with the shared Gherkin scenarios in [specs/behavior/](specs/behavior/), exercised
by both store test suites.

The legacy desktop app, its workflows and its specs are no longer on `main`. They
are archived at the git tag `desktop-app-final`.

## Local commands

Use Node.js 24 and run these from the repository root in order.

```sh
npm install --no-package-lock
npm run build
npm run typecheck
npm test
VELLUM_LOCAL_DEV=1 HOST=127.0.0.1 PORT=8787 node infra/local-dev.mjs
```

The local runner seeds an in-memory vault and exposes the Viewer at
http://127.0.0.1:8787/ and Streamable HTTP MCP at http://127.0.0.1:8787/mcp.

## Engineering rules

- Keep dependencies few and pin their versions.
- Add a regression test with every bug fix.
- Update the relevant Gherkin spec in the same PR as a behavior change.
- Use zero thick colored left-border accent stripes in the Viewer.
