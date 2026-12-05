# Tej's release integration

This extends the merged AI orchestrator and reservation/pickup workflow. It implements browser authentication, SMTP delivery, operator snapshots/history, driver delivery detail, integration with Mithil’s merged role screens, and self-hosted deployment/verification tooling. Mithil’s PR #9 owns the donor, receiver/profile, driver and operations UI, SSE client and optional browser SDK login. This change adds the server-managed login path and release acceptance without replacing his screens. Rushitha’s matching adapter, PostGIS search and offline evaluation were merged in PR #14; live routing provider configuration and production verification remain separate.

## Browser authentication

The gateway implements OIDC authorization code + PKCE with state and nonce validation. Access/refresh tokens remain server-side in Redis under opaque-session hashes. The browser receives an HttpOnly, SameSite=Lax cookie (Secure outside local development). In this gateway-managed mode, access/refresh tokens are never stored in browser JavaScript. The frontend discovers the gateway session before opening workspaces. When gateway login is disabled or an older gateway returns 404, Mithil’s existing memory-only browser SDK login remains available. A session-service outage fails closed. Configure the existing issuer, audience and JWKS plus `FOODBRIDGE_BROWSER_AUTH_ENABLED`, `FOODBRIDGE_OIDC_CLIENT_ID` and `FOODBRIDGE_PUBLIC_URL`. A confidential provider can also use `FOODBRIDGE_OIDC_CLIENT_SECRET`.

The callback validates the signed ID token, nonce, audience/issuer and consistency with the verified access-token subject. Login state is single-use and bound to a browser cookie. Refresh is serialized with a Redis lock, rotates refresh tokens when supplied, and cannot resurrect a concurrently logged-out session. Sessions have an absolute lifetime. The callback permits only the known workspace return paths. State-changing cookie requests require a trusted Origin; bearer clients retain existing behavior. Invalid cookies never become demo identities.

`GET /api/v1/auth/session` lists only active server-managed memberships. The header selector narrows them; it cannot grant a role. The same selection now applies to donor organizations. Logout deletes the server session, clears browser cookies and attempts refresh-token revocation when the provider advertises it. This is application logout; an identity provider may retain its separate SSO session.

Provision memberships with the trusted server CLI, never with browser claims:


```sh
uv run python scripts/provision_member.py --subject VERIFIED_OIDC_SUBJECT --organization-id EXISTING_ORG_UUID --role donor --display-name 'Demo donor'
```

Creating a user in Keycloak does not automatically grant FoodBridge access. The subject must be provisioned against an existing organization.

### Platform administrators

Platform administration belongs to an account (`users.platform_admin`), not to an organization role. An operator membership runs that organization's Operations workspace only. It does not grant administration. A platform administrator needs no donor, receiver, driver or operator membership. They use the separate **Admin** console (`/admin`) to grant and revoke every other account's roles, manage organizations, read the admin audit log and check system health. The `/api/v1/admin/*` endpoints ignore workspace role and organization headers, and they re-check the account flag in every transaction. Keycloak handles only the account (sign-up, sign-in, passwords). After signing in, a person without a role tells FoodBridge which organization they are with on their Home dashboard: they join an existing organization from a list or add a new one (name, street address, location and time zone). This sets `users.organization_id` (`/api/v1/account/organization`, migration `b7e3f1a9c2d4`) and grants nothing. They can change it until an administrator grants a role. Organizations added this way are marked **New** (`organizations.needs_review`). Granting the first role there marks them reviewed and is audited. Duplicate names (ignoring case and spacing) are refused, and the person is asked to join the existing organization instead. In Users & Roles, each card shows the account's organization in bold, and roles are granted there; there is no organization picker. Accounts that have not chosen one cannot be granted roles until they do. The migration assigns existing members the organization of one of their current memberships. Mark the first administrator with the trusted CLI, then grant further roles from the console:

```sh
uv run python scripts/provision_member.py --platform-admin --subject VERIFIED_OIDC_SUBJECT --display-name 'Platform Admin'
``` Login/provider tokens must not be printed in logs; the release stack disables API access logging so authorization codes are not logged from callback query strings. Redis contains credential material and must remain private, backed by protected storage. Losing Redis sessions requires users to sign in again; reservation truth remains in PostgreSQL.

### Authentication appearance

The self-hosted identity screens use `deploy/keycloak/themes/foodbridge`, inheriting Keycloak's native form templates and authentication behavior. Both local and production Compose profiles mount the same `apps/web/src/styles/theme.css` used by React into the theme as `css/shared.css`; the tracked placeholder is replaced by that read-only mount. `foodbridge.css` adapts only the identity-page layout, branding and native control classes. The realm selects `loginTheme=foodbridge`, including realms generated for production. Include the theme directory and shared CSS file in deployment artifacts; release them with the frontend so the login page cannot drift to a second palette. Do not duplicate the app tokens or replace native login actions/hidden fields to restyle a form.

Keycloak skips importing realms that already exist. For an existing persistent realm, deploy the theme assets and select **foodbridge** under Realm settings → Themes → Login theme, then save. Keep the realm display name/branding aligned with the supplied realm configuration; do not delete a realm or its users to apply a visual update. The local test realm is disposable; production updates must retain users, clients, credentials and sessions. Coordinate identity-theme changes with Tej and shared visual changes with Mithil.

Release browser acceptance explicitly checks the real identity page against the app's rendered primary sign-in control (background, text color, font, size, radius and height), password visibility, invalid-password feedback, identity-provider error rendering, mobile width and accessibility. This is separate from successful OIDC protocol processing. New enabled authentication flows must also receive a visual check when added; inheriting a theme alone is not evidence that an untested flow has been verified.

## External notification adapter

`notification_mode=smtp` selects a real SMTP adapter through the existing durable notification worker. It resolves the notification's user to a consent-attested contact and checks current user/activity/audience membership before sending. An optional domain allowlist constrains test destinations. TLS uses the system trust store; unauthenticated plaintext transport is permitted only in local development. SMTP calls are bounded and occur outside database write transactions.

Contacts use the additive migration `74f61c890a12`, following `6331d74ea8b4`. No preexisting user is opted in automatically. A trusted administrator must first verify address ownership and consent, then provision it:

```sh
uv run python scripts/provision_member.py --subject VERIFIED_OIDC_SUBJECT --organization-id EXISTING_ORG_UUID --role donor --display-name 'Demo donor' --email VERIFIED_TEST_ADDRESS --attest-verified-contact-and-consent
```

Email contains an event name and sign-in link, not donor text, locations or model output. Stable Message-ID values correlate retries. A sent receipt means SMTP acceptance, not guaranteed inbox delivery/read status. SMTP has no universal idempotency guarantee: an ambiguous acceptance can cause duplicate mail on retry. Invalid/missing/disabled contacts fail without exposing their address or provider exception in routine logs. A provider's verified sender and credentials are still required to deliver over the public internet. No public SMS adapter is claimed.

## Driver and operations handoff

The driver screen calls existing assignment/accept/decline/pickup/delivery commands. Pickup requires explicit handling/quantity confirmation; delivery requires separate confirmation. The server enforces versions, actor scope, quantity and expiry rules. The driver response adds receiving organization, delivery location and a timestamped route snapshot. It never represents that saved estimate as live navigation.

Operator routes now include:

- `GET /api/v1/operations/donations` with bounded cursor pagination.
- `GET /api/v1/operations/donations/{id}` for a current scoped snapshot.
- `GET /api/v1/operations/donations/{id}/history?after_version=0&limit=100` with version pagination.

The merged operations screen consumes Mithil’s `/workflow/donations` and detail/history reads plus existing summary, failure/replay and orchestrator-audit APIs. The additive `/operations/donations` endpoints remain available to other clients. Events trigger fresh snapshots; reconnect and expired cursors reconcile snapshots. The connection state is visible. Actor changes restart requests; server authorization remains authoritative. The shared integration preserves Mithil’s role workspaces, receiving-profile editing, timeline, newest-first pagination and stream reconnection behavior.

The additive DTOs come from canonical Python models and regenerated schema/TypeScript/OpenAPI. A stale command refreshes current state; request identities are retained across an unchanged client retry. The operator release check is aligned with the donor-organization scope used by operations reads and failures.

## Isolated local acceptance stack

The overrides use their own Compose project, volumes, ports and session-cookie name; they do not overwrite `.env` or the ordinary demo database. Start Docker and run from the repository root:

```sh
make release-up
FOODBRIDGE_BACKEND_IMAGE=foodbridge-backend:release-local docker compose -p foodbridge-release -f compose.yaml -f compose.release-local.yml exec -T api uv run --no-sync python scripts/seed_release_demo.py
```

`make release-up` ([release_stack.sh](../../scripts/release_stack.sh)) applies every private, gitignored `deploy/runtime/compose.*.yml` override. When one sets a real `FOODBRIDGE_SMTP_HOST`, the script also writes that account into the Keycloak realm, so verification and password-reset emails use it after every restart, including restarts after a fresh Keycloak volume. Without an override, all mail stays in Mailpit. `make release-down` stops the stack and keeps its volumes. `make release-status` shows the overrides and email host in use. Start the stack through these targets rather than a hand-written `docker compose` command, which silently drops the private override.

Open <http://localhost:55173>. Sign in as `tej-demo` with password `FoodBridge-Local-Only-1` for the member workspaces, or as `platform-admin` with password `FoodBridge-Admin-Local-1` for the Admin console. These are explicitly synthetic local-only credentials, never imported by the production configuration generator. The local Keycloak administration page is <http://localhost:55173/identity/admin/>; its bootstrap user is `local-admin` with password `foodbridge-local-only`. The test inbox is <http://localhost:55173/test-inbox/>. Every permitted SMTP destination ends in `example.test`, so no public recipient receives a message.

The `tej-demo` identity has donor/recipient/driver/operator memberships and is not a platform administrator. The `platform-admin` identity has no memberships and only administers accounts. Keycloak imports the realm file only when it first creates the realm. For an existing local realm, add the `platform-admin` user from `deploy/keycloak/local-realm.json` through the Keycloak admin console's partial import, keeping its fixed id. The seed binds the synthetic driver to that identity in this isolated database. These demo memberships are not a production provisioning policy. Existing fixture receiving/driver windows are preserved and expire; use a separate fresh project or reviewed versioned fixture updates when needed, never drop shared data to make a test pass.

Run the release browser acceptance against that running stack:

```sh
FOODBRIDGE_RELEASE_E2E=1 npm run test:e2e
```

The test uses real Keycloak login, API cookies, PostgreSQL/Redis/workers, donor posting, receiver acceptance, driver pickup/delivery, operations history and a Mailpit SMTP inbox. It also verifies cross-organization denial, CSRF rejection, disconnect/reconnect, mobile width and logout. SDK login and workspace behavior have separate browser regression tests. Matching/routing remains explicitly synthetic. This local test defaults to rules-mode AI so it consumes no Gemini quota; model behavior is covered separately by the orchestrator suite.

Run the release and road-routing stacks sequentially on memory-constrained laptops; a 2 GB Docker VM can kill Keycloak when both worker sets run together. Stop the other project without deleting volumes. For a live-model acceptance run, add a private Compose override selecting the same app-wide provider/model as `.env` on every backend service; the checked-in release override deliberately selects rules. Restart all backend services together. Live extraction may take longer than fixture extraction, so the browser allows the shared client's bounded request budget. Do not add provider-specific behavior to the role screens or tests.

## Self-hosted deployment and operations

See [deployment](../deployment.md). `deploy/compose.production.yml` is a separate public-host profile: production-built static frontend, Caddy TLS and immediate SSE forwarding, PostgreSQL/PostGIS, private Redis, all four workers/relays, self-hosted Keycloak with its own database, and protected Prometheus metrics. Only the web gateway publishes ports. The local test realm/passwords and Mailpit are absent from production.

Generate private runtime configuration after choosing two DNS names and reviewed unique image tags/digests:

```sh
uv run python scripts/init_deployment.py --domain food.example.org --auth-domain login.example.org --backend-image registry.example.org/foodbridge-api:REVIEWED_SHA --web-image registry.example.org/foodbridge-web:REVIEWED_SHA
```

This writes ignored `deploy/runtime/runtime.env`, `realm.json` and a monitoring credential. It refuses to overwrite existing credentials. Domains must point to the host and ports 80/443 must be reachable before public certificate issuance works. Build the web image with `deploy/Dockerfile.web`; the same backend image must be used by API and workers. Configure real matching, model/provider secrets and SMTP separately. Generated settings keep notification sending disabled until explicitly configured.

The Keycloak bootstrap administrator is `foodbridge-admin`; its generated password is in the private runtime file. Create real provider users there and provision their verified subjects/memberships using the CLI. After bootstrap, replace the bootstrap credential and restrict identity administration according to your host policy.

`GET /internal/metrics` requires a private bearer token and is blocked at the public gateway. Metrics cover outbox backlog, due steps, queue sizes and notification states. Prometheus includes unavailable/stalled/failure rules. Alert delivery to an external on-call destination still requires a chosen receiver; this setup does not send unsolicited alerts.

Backup and isolated restore verification:

```sh
uv run python scripts/database_backup.py --compose deploy/compose.production.yml --env-file deploy/runtime/runtime.env backup --archive deploy/backups/BEFORE_RELEASE.dump
uv run python scripts/database_backup.py --compose deploy/compose.production.yml --env-file deploy/runtime/runtime.env verify-restore --archive deploy/backups/BEFORE_RELEASE.dump
```

Quiesce writers for a comparable verification snapshot. Dumps have mode 0600; encrypt and copy them to protected off-host storage under your retention policy. Restore creates only a new `foodbridge_restore_*` database, never overwrites live data, compares migration/counts and checks active-reservation uniqueness. A failed isolated target remains for inspection; remove it deliberately when finished. Provider notification reconciliation remains an operator decision when recovering real production state.

Promote or roll back image references:

```sh
uv run python scripts/release_control.py --record deploy/releases/NEW_RELEASE.json --backend-image registry.example.org/foodbridge-api:NEW_SHA --web-image registry.example.org/foodbridge-web:NEW_SHA
uv run python scripts/release_control.py --record deploy/releases/ROLLBACK.json --rollback deploy/releases/NEW_RELEASE.json
```

The tool records previous image references, applies additive migrations on promotion, starts the consistent service set and checks readiness/migration state. Rollback never automatically downgrades a database. Confirm schema compatibility before rolling images back. The tool also runs `scripts/smoke_gateway.py` against the public HTTPS origin to verify static serving, API readiness and internal-route isolation. A ready service set is still recorded as awaiting authenticated acceptance, not as a verified end-to-end release.

A real server/domain, sender/provider account, production matching/routing and final browser acceptance are still prerequisites for shared release sign-off. Local tests and deployable files cannot establish that an unprovisioned public environment is working.

## Account signup and recovery

The local browser-session profile enables **Create account** on the workspace welcome screen and **Forgot password?** on the identity sign-in form. Keycloak 26.8 uses email-first registration: enter username, email and name, verify the emailed link, then choose a password (minimum 12 characters, including at least one uppercase letter, one number and one special character, with a live Weak/Good/Strong strength meter). Verification can be resent after Keycloak's native 30-second cooldown. Password recovery sends a native, single-use action link; its initial confirmation does not reveal whether an account exists. Authentication, password policy, action-token validation and credential storage remain owned by Keycloak.

Local identity mail goes to [Mailpit](http://localhost:55173/test-inbox/), not a public inbox. The `foodbridge-local` child theme adds a test-inbox link and inherits the shared FoodBridge appearance. Registration and verification templates retain native forms and action URLs; the two presentation overrides were based on Keycloak 26.8.2 and must be reviewed when upgrading it. Signup, verification, password setup, reset and error screens use the app's shared CSS tokens.

A verified account receives **no organization or role automatically**. Signed-in users without the selected role see a workspace-access explanation and **Check access again**; they must be provisioned by the coordinator using the existing membership command above. Do not turn signup into a donor/driver/operations role selector or grant memberships from browser input. This is not an organization onboarding implementation.

`FOODBRIDGE_BROWSER_REGISTRATION_ENABLED` controls the app's registration entry point and defaults to false. The local release profile enables it. `/auth/session` and generated `BrowserSessionRead` expose the additive `registration_enabled` flag to the shared client; Tej/Mithil review applies. The OIDC registration path uses standard `prompt=create` and the same state, nonce, PKCE and callback validation as login. `FOODBRIDGE_BROWSER_LOGIN_TTL_S` defaults to 1800 seconds (bounded 300–3600); Redis login state and its HttpOnly cookie share that expiry. User-generated action links expire after 900 seconds in the supplied realm. Stale browser callbacks show a themed recovery page without creating a session.

Production generation deliberately removes local SMTP settings and the local inbox theme, and leaves realm registration/password reset disabled until a real sender is configured. Before enabling them, configure and test a TLS SMTP sender in Keycloak **Realm settings → Email**, enable **User registration** and **Forgot password** in Login settings, retain **Verify email**, and set the backend registration flag to true. Existing realms need an explicit settings update; startup imports never overwrite them. Backend notification SMTP settings do not configure Keycloak's separate account-email sender. No public email delivery is claimed from Mailpit testing.

Local verification on 2026-11-18: `make check` passed (240 Python unit tests, 14 frontend tests, build/contracts/docs checks); `make integration` passed all 78 tests against PostgreSQL/PostGIS and Redis. Workspace browser acceptance passed 52 tests, with the separate full-workflow test skipped in that fixture suite and exercised by the real release suite instead. Four real-stack browser tests passed, covering themed identity/error screens, donor-to-delivery and the account email lifecycle; an additional real-stack unknown-account reset test passed. Account acceptance consumed captured SMTP links, verified resend and password setup, rejected a tampered link, checked unprovisioned access, recovered a password, rejected the old password and reused reset link, and signed in with the replacement. This is local evidence, not public SMTP delivery or hosted acceptance.

## One local entry point

The local review/release profile publishes only **http://localhost:55173**. Caddy serves the built app, forwards `/api/*` to FastAPI, `/identity/*` to Keycloak, and `/test-inbox/*` to the local email preview. Login, registration, password reset and email action links remain on that same origin. The API, PostgreSQL, Redis, Keycloak, Mailpit and workers communicate over the private Compose network and have no host port mappings. Seeing container ports such as `8000/tcp` in Docker is not a published host listener; only `127.0.0.1:55173->5173/tcp` is exposed. The root development profile still exposes developer ports for independently running services; use the release profile for review/demo. Production uses the existing TLS gateway on ports 80/443 and a separate identity hostname, with no Mailpit.

Local Keycloak accounts now persist in `keycloak-local-data`; normal `up --build`/container recreation retains them. Do not use `down -v` when retaining local data. For an existing pre-volume setup, stop Keycloak, securely copy its `/opt/keycloak/data/h2` directory into `h2/` of the new named volume, which is mounted at `/opt/keycloak/data` (owner UID 1000), and start the updated profile. Do not delete users or realms to change the issuer path. Previously issued sessions/links with the old issuer may require a fresh sign-in/email.

For deliberate host-side debugging only, append `-f compose.release-debug.yml` to enable loopback PostgreSQL `55432`, Redis `56379` and API `58000`. With that override, integration checks can use:

```sh
FOODBRIDGE_DATABASE_URL=postgresql+psycopg://foodbridge:foodbridge_local@localhost:55432/foodbridge FOODBRIDGE_REDIS_URL=redis://localhost:56379/0 make integration
```

Re-run Compose `up -d` without the debug override afterward to remove those listeners. Do not add the debug override to the demo command or CI release browser profile. Identity proxy paths follow [Keycloak's documented relative-path configuration](https://www.keycloak.org/server/reverseproxy); Mailpit uses its [documented webroot configuration](https://mailpit.axllent.org/docs/configuration/proxy/).

Single-entry-point verification: Docker's resolved profile and live port mappings expose only `55173`; OIDC discovery advertises the `/identity` issuer and endpoints on that origin. The Mailpit UI loaded its assets/API through `/test-inbox/` with only the app origin requested and no browser JavaScript errors. Identity visual comparisons wait for loaded stylesheet values before asserting against the app controls, including a cold cache.

After moving to the gateway, the real-stack donation workflow, account email lifecycle and unknown-account recovery checks passed. Both identity visual/accessibility checks passed after making stylesheet assertions await loading. `make check` also passed. A previously registered local account was confirmed present after copying the stopped identity database into the persistent volume. No application schema or queue semantics changed in this gateway update; the preceding 78-test infrastructure integration result remains separate evidence.
