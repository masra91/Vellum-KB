# Core and MCP security regression tests

These results cover 111 selected mutations against base `708e445852350f0ec9808b7c24fc1b260bc0347b`.
Each probe changed one condition or transformation in an isolated package copy.
The unmodified control passed 35 core and 28 MCP tests. For each core survivor the MCP
suite also ran against the rebuilt core. Each probe restored the original source before
the next run. A kill required a failing test. No timeout or failed build counted.

| Area | Tested | Killed by existing tests | Survived, then killed | Remaining |
| --- | ---: | ---: | ---: | ---: |
| Core domain, queue, partitions and audit | 48 | 31 | 17 | 0 |
| Tool scopes | 19 | 4 | 15 | 0 |
| Tool strict schemas | 19 | 1 | 18 | 0 |
| Auth, validation and diagnostics | 12 | 6 | 6 | 0 |
| HTTP boundaries | 13 | 4 | 9 | 0 |
| **Total** | **111** | **46** | **65** | **0** |

## Mutation matrix

Each comma-separated entry below represents one independent probe. The columns
distinguish the first suite that caught the change. A dash indicates no cases.

| Core checks | Existing tests | Added tests |
| --- | --- | --- |
| Sensitivity labels (since removed, with these probes) | C01 lower default rank, C02 exclude equality, C03 choose later tied label, C04 allow unknown grant, C05 default empty list to shareable | — |
| Source fencing | — | C06 resolve just one delimiter collision, C07 omit ID quoting, C08 trim content |
| Quote matching | C10 omit prior whitespace correction, C44 accept blank text | C09 skip literal-first match, C11 ignore acceptance, C12 ignore source ID mismatch, C13 allow trailing offset slack, C14 allow leading slack, C43 accept no quotes |
| Work depth | C15 allow children at depth two, C17 permit enqueue at depth three | C16 allow fractional parent depth |
| Lease and base sequence | C18 ignore connection, C20 accept equality on expiry, C21 defer reclaim at equality, C22 ignore current head, C23 ignore expected base, C45 ignore token mismatch | C19 ignore principal, C26 allow shorter renewal |
| Scheduling and failure | C24 extra timeout attempt, C25 extra failure attempt, C36 omit dead-letter audit, C39 omit claim fence, C40 store raw failure, C46 ignore dependencies, C47 ignore backoff, C48 retry permanent failure | C41 omit work visibility from selection |
| Receipts | C27 ignore payload hash conflict, C29 skip visibility on replay | C28 omit connection from receipt key |
| Partition and audit | C30 start sequence at zero, C32 omit tenant key, C33 return live operation result, C35 remove audit query filter, C37 ignore citation visibility, C42 accept all audit subjects | C31 merge agent claims into observations, C34 omit owner requirement, C38 expose stored append result |

Each tool had two probes. S widened the scope list with `add_source` on read tools
or `read` otherwise. Z replaced the outer strict object schema with one that strips
extra keys. The tests check the specific scope or validation failure and the audit
side effects, so a later store rejection cannot stand in for input validation.

| Tool | Scope probe | Schema probe |
| --- | --- | --- |
| kb_search | S01 added | Z01 existing |
| kb_evidence | S02 added | Z02 added |
| kb_get_entity | S03 added | Z03 added |
| kb_get_connections | S04 added | Z04 added |
| kb_get_source_passage | S05 existing | Z05 added |
| kb_list_changes | S06 added | Z06 added |
| kb_check_citations | S07 added | Z07 added |
| kb_add_source | S08 added | Z08 added |
| kb_add_directive | S09 added | Z09 added |
| kb_list_reviews | S10 added | Z10 added |
| kb_resolve_review | S11 existing | Z11 added |
| queue_enqueue | S12 added | Z12 added |
| queue_claim | S13 existing | Z13 added |
| queue_heartbeat | S14 added | Z14 added |
| queue_commit | S15 added | Z15 added |
| queue_fail | S16 added | Z16 added |
| queue_status | S17 added | Z17 added |
| queue_requeue_dead_letter | S18 existing | Z18 added |
| audit_query | S19 added | Z19 added |

| Server checks | Existing tests | Added tests |
| --- | --- | --- |
| Authorization | A01 omit scope check, A02 omit space check, A03 omit denial audit, A06 accept any bearer digest | A04 wrong scope denial reason, A05 wrong space denial reason, A07 share mutable input grants, H13 omit unauthenticated audit |
| Diagnostics and validation | A08 forward raw tool exceptions, A12 allow whitespace reasons | A09 forward raw failure to store, A10 return raw stored errors, A11 omit timestamp parse check |
| Origin | H09 omit MCP check, H10 omit REST check | H01 compare listener host only, H02 compare configured host only |
| Media type and body size | — | H03 accept JSON prefixes, H04 reject exact limit, H05 omit streamed cap, H11 omit resolve media check, H12 omit requeue media check |
| Static files | H06 omit real target containment, H08 omit asset symlink check | H07 allow sibling prefix matches |

## Production changes and coverage

- The stack scanner retains the first unmatched candidate until a close or a rooted path confirms a frame. It never searches a suffix per opening parenthesis. The wall-clock test measures the whole sanitizer with `process.hrtime.bigint()` at 2k, 4k, 8k and 16k candidates, using eleven samples per size and a median under 5 ms at 16k.
- Change feeds honor the same preview permission as source lists. Audit writes derive identity from the server record, and failed access to a missing partition advances a tenant-specific global denial sequence.
- Worker failures and audit error projections redact diagnostic text, including legacy rows, without rewriting history. Audit text matching uses the sanitized view. The synthetic failure reason no longer contains stack frames.
- Auth resolvers return independent grants. JSON validation checks reserved keys before SDK normalization, and shared timestamp validation rejects impossible days. All MCP POSTs validate JSON media type and any supplied Origin. Viewer queue reads stop on the first denial, and unavailable dead letters return 404.
- The tests use local synthetic principals, an in-memory store, SQLite and loopback HTTP. They exercise the 19 MCP tools and all Viewer routes with equal tenant-local space IDs. Totals count only records in the caller's space. Single-item responses keep their existing unavailable shape.

Run the checks sequentially from the repository root.

```sh
npm run typecheck --workspace=@vellum/core && npm run build --workspace=@vellum/core
npx vitest run --root packages/core --maxWorkers=1 --no-file-parallelism
npm run typecheck --workspace=@vellum/mcp-server && npm run build --workspace=@vellum/mcp-server
npx vitest run --root packages/mcp-server --maxWorkers=1 --no-file-parallelism
```

To display timing samples, add `--reporter=verbose --silent=false` to the core Vitest command.
