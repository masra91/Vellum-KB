# Vellum operator checklist

M2 is local validation only. The following portal, registry and live checks are for Mason after M3 approval. No deployment, subscription change, domain purchase or image publication is part of M2.

## 1. Fix the identity boundary

- [ ] Canonical HTTPS origin: `https://vellum.mason-allen.dev`. Use this exact host in every step. Set `VELLUM_ORIGIN=https://vellum.mason-allen.dev` without a path or trailing slash. Leave local development mode disabled.
- [ ] Choose the stable tenant and space identifiers before first use. The parameters default to `personal` and `library`. Changing these points the application at different storage partitions.
- [ ] In the [Microsoft Entra admin center](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), select **App registrations → New registration**. Name it Vellum, choose **Personal Microsoft accounts only** and add a **Web** redirect URI of `https://vellum.mason-allen.dev/auth/callback/microsoft`.
- [ ] Record the **Application (client) ID** as `VELLUM_MICROSOFT_CLIENT_ID`. In **Certificates & secrets**, create a client secret with an expiry reminder. Put its **value** straight into the deployment secret manager as `VELLUM_MICROSOFT_CLIENT_SECRET`. Leave implicit grants and public client flows disabled. Vellum requests only `openid profile` using the consumers authority, authorization code flow and S256 PKCE.
- [ ] Generate at least 32 random bytes in the secret manager and save a base64url representation as `VELLUM_SIGNING_KEY`. All replicas must use the same signing key. Rotation invalidates sessions, OAuth access tokens, in-progress logins and client registrations. Plan for client re-registration.
- [ ] Leave `VELLUM_ALLOWED_PRINCIPALS` empty at first. Empty denies everyone, including API tokens. The service neither infers ownership from the first login nor uses email to identify a user.

## 2. Prepare the image and parameters

- [ ] Use a clean integrated checkout with all four workspaces. Install dependencies on Node 24 and run the workspace build and tests. The image entry point imports M1's `createVellumHttpHandler`, serves `packages/web/dist` and mounts M2's managed identity backend. The maintenance command runs independently of the HTTP process.
- [ ] After approval, build the Linux image from the repository root with `docker build --platform linux/amd64 -f infra/Dockerfile -t "$VELLUM_IMAGE_TAG" .`. Use the approved GHCR workflow with package write permission to publish. Pin `VELLUM_IMAGE` to `ghcr.io/<owner>/<package>@sha256:<digest>`. Keep private source and packages private. Confirm GHCR usage stays within the available allowance.
- [ ] For a private package, set `VELLUM_GHCR_USER` and a pull-only `VELLUM_GHCR_TOKEN` with package read access. Keep both unset for an already public image. No ACR is required. Pass secrets through protected workflow inputs or a secret manager. Never put secrets in the build context, shell arguments, source control or logs.
- [ ] Use `main.bicepparam.example` as the template for a transient `.bicepparam` file beside `main.bicep` in the deployment workspace. It reads deployment environment variables. Keep the initial UTC month start for subsequent `budgetStart` values. Do not retain compiled parameter JSON, which may contain secrets.
- [ ] Choose a new dedicated Vellum resource group in a subscription billed in USD. Confirm resource group budget support, forecast availability, Consumption profile availability, resource creation and role assignment rights. Verify the subscription's data residency and log ingestion requirements before approving deployment.
- [ ] The [budget API](https://learn.microsoft.com/en-us/azure/templates/microsoft.consumption/budgets) allows five notifications per budget. Vellum uses two monitors for the **same $20 monthly resource group spend**. One monitors Actual and one Forecasted. Both email `azure@mason-allen.com` at 25% ($5), 50% ($10), 75% ($15) and 100% ($20). Check the recipient and all eight rules in Cost Management. Alerts can lag and do not stop spending. Check Blob versions, backup growth, log volume and job executions regularly.
- [ ] Keep the daily job disabled until bootstrap succeeds. The app and optional job each have their own system-assigned managed identity with Blob Data Contributor and Table Data Contributor on this storage account. Shared keys and anonymous blobs are disabled. The runtime expects the `vellum` container and `vellumspace`, `vellumtokens`, `vellumidentities` tables from Bicep. Allow time for role propagation before testing data access.

## 3. Bind HTTPS and bootstrap the owner

- [ ] Once deployment is authorized and complete, open the app's **Custom domains** pane and [add `vellum.mason-allen.dev` with a managed certificate](https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates). Authoritative DNS for `mason-allen.dev` is at `dns1.registrar-servers.com` / `dns2.registrar-servers.com` (Namecheap-style records): create a `CNAME` record with host `vellum` pointing to the Container App FQDN (`output host`), and a `TXT` record with host `asuid.vellum` set to the portal's exact domain-verification ID. Wait for verification, certificate issuance and binding. Verify HTTPS at `https://vellum.mason-allen.dev`, certificate hostname and expiry. Keep insecure ingress off.
- [ ] Visit `/auth/login/microsoft` from the canonical host in a private browser. Sign in with Mason's intended personal account. With the allowlist empty the recovery page shows only the verified, provider-specific principal ID for this login. Verify the account independently before copying that ID. Never copy a callback URL, cookie or token.
- [ ] Set `VELLUM_ALLOWED_PRINCIPALS` to that single complete ID and activate the updated revision through the approved deployment workflow. On startup a single configured owner creates the initial private library if missing. Later allowlist edits do not rewrite ACLs. If replacing an owner, arrange an explicit membership migration before changing identity. Reopen sign-in and confirm the correct library appears.
- [ ] Test an unlisted account in a different browser. Verify denial, the restrictive recovery CSP and the absence of a new session. Inspect the `auth.denied` audit. Anonymous M1 request denials are stored separately under the reserved unauthenticated/global partition.
- [ ] Viewer writes require the same origin plus the `X-CSRF-Token` header obtained in memory from `GET /auth/csrf`. Use `POST /auth/logout` with this header. The session cookie is Secure, HttpOnly, host-only and lasts eight hours. Avoid logging request headers, callback queries, request bodies or streamed MCP inputs.

## 4. Optional identity providers

- [ ] For [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect), configure the consent screen and a Web OAuth client. Register `https://vellum.mason-allen.dev/auth/callback/google`, set `VELLUM_GOOGLE_CLIENT_ID` and bind `VELLUM_GOOGLE_CLIENT_SECRET` from a Container Apps secret. The client uses S256 and `openid profile`.
- [ ] For [Sign in with Apple](https://developer.apple.com/help/account/capabilities/configure-sign-in-with-apple-for-the-web/), associate a Services ID with the primary App ID, verify `vellum.mason-allen.dev` and add `https://vellum.mason-allen.dev/auth/callback/apple` as a return URL. Set `VELLUM_APPLE_CLIENT_ID` to the Services ID, plus `VELLUM_APPLE_TEAM_ID` and `VELLUM_APPLE_KEY_ID`. Store the PKCS#8 signing key in `VELLUM_APPLE_PRIVATE_KEY` using a secret reference. Apple uses `name`, cross-site `form_post` and a five-minute ES256 client secret. Only the temporary flow cookie needs SameSite=None.
- [ ] Optional provider settings require additional revision environment variables and secret references. Preserve them in the deployment workflow when redeploying. Check `GET /auth/providers`. Distinct provider, issuer and subject triples receive distinct IDs. Never merge accounts using an email or display name.
- [ ] Leave explicit linking off by default. If separately authorized after verifying both identities, an operator can provision an enabled mapping in `vellumidentities` with PartitionKey equal to the tenant, RowKey equal to the verified provider-specific ID, string `principalId` equal to the existing owner ID and boolean `enabled`. Enable `VELLUM_EXPLICIT_LINKS=1` only when ready. The mapped principal must still pass the allowlist and membership checks. No public endpoint writes mappings.

## 5. Verify before accepting live traffic

The following static checks use a local emulator and compile the template without a deployment.

```sh
npm run build --workspace=@vellum/core
npm run typecheck --workspace=@vellum/azure-store
npm run build --workspace=@vellum/azure-store
npm run test --workspace=@vellum/azure-store
az bicep build --file infra/main.bicep --stdout > /dev/null
```

After M3 approval and deployment, run unauthenticated probes without printing headers or credentials.

```sh
curl -fsS "$VELLUM_ORIGIN/health"
curl -fsS "$VELLUM_ORIGIN/auth/providers"
curl -fsS "$VELLUM_ORIGIN/.well-known/oauth-protected-resource/mcp"
curl -fsS "$VELLUM_ORIGIN/.well-known/oauth-authorization-server"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$VELLUM_ORIGIN/mcp"
```

- [ ] Expect live Azure health, Microsoft enabled, a canonical `/mcp` resource, S256 authorization metadata and HTTP 401 for the last probe. Test an [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) client with one registered callback, explicit consent and the exact resource URL at authorization and token exchange. Supported redirects are Claude's `/api/mcp/auth_callback`, ChatGPT's `/connector_platform_oauth_redirect` or `/connector/oauth/<id>`, and HTTP loopback with an explicit port and `/callback` or `/oauth/callback`. Access lasts 15 minutes, then requires authorization again. On the consent page the owner chooses no access, read, write or admin for each space. A connection sees everything in the spaces it may read. Only the owner and connections with admin access can read a space's audit log. OAuth additions always wait for review.
- [ ] Issue PATs only from a trusted administrative process with `mintBearerToken`. Use a distinct connection ID, explicit spaces, scopes and daily quota. Transfer the returned raw value directly to the client secret manager once. Store only the digest for `revokeBearerToken`. The UTC daily quota reserves slots for sources, directives, queued items and follow-ups. Failed attempts can consume slots. Verify a revoked connection fails.
- [ ] Exercise ingest, exact citation checks, worker claim and commit, replay, search, review and the audit viewer with non-sensitive fixtures. A commit must fit one [entity group transaction](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions). Split larger jobs before submission. Keep each serialized record below the 32,000 UTF-16 code-unit guard. Raw sources remain in Blob Storage.
- [ ] Enable maintenance only after checking the first library and both identities' grants. The optional job runs at 04:15 UTC. Verify dated NDJSON backups, FTS5 snapshots and artifact publication. GC limits deletion to recognized orphan data older than 24 hours, preserving backups and active references. Failed artifact publication can be repaired by exact replay or GC. Treat backups as sensitive, including lease state. The job also copies rows and source files to a second account in another region. Follow [RESTORE.md](RESTORE.md) to set up, check and restore-test that copy before relying on it. Provider configuration and token records need separate recovery planning.
- [ ] Check the 30-day Log Analytics retention and 0.1 GB daily cap. Track ingestion and actual cost independently. If the cap is reached, operational logs may be incomplete. The append-only application audit lives in Table Storage.
