# Vellum

Vellum is a knowledge service built around immutable sources and a rebuildable
knowledge graph. External agents search for evidence, claim transactional queue
items, and submit cited changes. The server validates those changes
deterministically and makes zero model calls.

## Quick start

Use Node.js 24. From the repository root, install the workspace dependencies,
build the packages, and start the local service.

```sh
npm install --no-package-lock
npm run build
VELLUM_LOCAL_DEV=1 HOST=127.0.0.1 PORT=8787 node infra/local-dev.mjs
```

The local server binds to loopback and seeds a synthetic vault in memory.

- Open the [Human Viewer](http://127.0.0.1:8787/) to browse sources, entities,
  claims, and their connections, resolve reviews, and inspect queue and audit activity.
- Point a Streamable HTTP MCP client at `http://127.0.0.1:8787/mcp` to query
  evidence, ingest sources, and work the queue. See the
  [MCP and Viewer contracts](specs/architecture/vellum-mcp-v1-contracts.md)
  for the tool and API lists.

## Architecture

The agent client sends MCP requests to `packages/mcp-server`. The Human Viewer
in `packages/web` uses the same service through its REST API. The server
authenticates requests and uses the domain and store contracts from
`packages/core`. Local development uses core's `InMemorySpaceStore`, while the
Azure service uses `AzureSpaceStore` from `packages/azure-store`, backed by Azure
Table and Blob Storage. `packages/eval` contains the MCP evaluation harness.
`infra/` contains the local runner and Azure deployment configuration.

## Checks

After installing and building, run these from the repository root.

```sh
npm run typecheck
npm test
npm -w @vellum/core test -- src/gherkin.test.ts --maxWorkers=1 --no-file-parallelism
```

The focused command checks the Gherkin parser and scenario bindings. The full
suite exercises shared scenarios from [specs/behavior/](specs/behavior/) against
both the in-memory store and the Azure store running on Azurite.

## Legacy desktop app

The previous desktop app, its workflows and its specs are no longer on `main`.
They are archived at the git tag `desktop-app-final`. To browse them, check out
the tag.

```sh
git checkout desktop-app-final
```
