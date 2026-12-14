# Yurumeet Mobile

日本語: [README.ja.md](README.ja.md)

Talk-first Tauri mobile client for the shared Yurucommu family API (`iOS` and `Android` only; desktop targets are intentionally disabled).

Yurumeet Mobile owns the `yurume` client identity (`com.yurumeet`, scheme `yurume://`) and maintains an independent bundle and release lifecycle from Yurucommu Mobile. Users can connect through the **Takosumi App Install Roundtrip**, a trusted QR payload, or a manually entered HTTPS URL (including servers deployed directly to Cloudflare via the product adapter's direct-deploy URL).

## Architecture & Boundaries

- **Shared mobile foundation (`../mobile-kit`)**: Consumed from the sibling standalone [`@takosjp/mobile-kit`](https://github.com/tako0614/mobile-kit) checkout (`file:../mobile-kit`). Owns host discovery (`/.well-known/yurucommu`), OIDC PKCE & token exchange, multi-account Stronghold storage, Takosumi `/install` roundtrip nonce & callback validation, and shared Solid onboarding/shell chrome.
- **Product shell (`src/`)**: Talk-first DM and group conversations, message requests, contact search (`@user@server`), inline message editing & deletion, lazy media attachments & uploads, viewport-scoped observed read receipts (`read-observed` v1), account-scoped encrypted draft & uncertain-send recovery, notification target resolution, and Android Back handling.
- **Native layer (`src-tauri/`)**: Mobile-only Tauri v2 configuration (`com.yurumeet`, scheme `yurume`, Android `minSdkVersion: 28`, `freezePrototype: true`), strict WebView CSP/devCsp split, and product-owned `keystore` and `mobile-push` plugins.
- **Authentication & host requirements**:
  - Requires host capability `client.yurume.messages.v1` before sign-in.
  - Supports both host-advertised OIDC PKCE (`openid profile email`, exchanged immediately for a family-host session — no provider `offline_access` or refresh token is requested or stored) and host password sessions.
  - Setup tickets received from Takosumi are unverified connection hints, never proof of authentication or deployment completion.
  - Authenticated external-browser shortcuts remain disabled until the host defines a one-time browser-session handoff contract.

## Getting Started & Local Development

Requires Bun and an adjacent standalone `mobile-kit` checkout at `../mobile-kit`.

```sh
bun run bootstrap      # bun install --frozen-lockfile
bun run check          # portable gate: fmt:check, typecheck, test, build
bun run mobile:check   # Tauri mobile doctor + portable gate
```

The desktop `tauri:dev` and `tauri:build` commands intentionally exit with status `64`. Use `tauri:android:*` or `tauri:ios:*` for native builds and development.

### Run Android from the Command Line

With Android SDK/NDK, Rust Android targets, a generated Android project (`bun run tauri:android:init`), and a connected device or emulator, launch directly without opening Android Studio:

```sh
bun run tauri:android:dev "<device-name>"
```

For a physical device reaching the dev server over LAN, pass the reachable development host IP via `--host` (forwarded to Vite as `TAURI_DEV_HOST`):

```sh
bun run tauri:android:dev "<device-name>" --host "<dev-host-ip>"
```

Pass `--open` only when you want to use Android Studio:

```sh
bun run tauri:android:dev --open --host "<dev-host-ip>"
```

## Portable & Release Quality Gates

| Command | Purpose |
| --- | --- |
| `bun run check` | Portable gate (`fmt:check`, `typecheck`, `test`, `build`) |
| `bun run mobile:doctor` | Static validation of Tauri config, mobile-only capabilities, plugins, and local toolchain |
| `bun run mobile:check` | Runs `mobile:doctor` followed by `check` |
| `bun run mobile:native-release-check` | Strict native/store readiness gate (generated projects, keystore, APNs/FCM wiring, native toolchains) |
| `bun run mobile:release-evidence-check` | Verifies operator-private signing, store, device, OIDC, and push evidence |
| `bun run release:repo-check` | Fails only repository-actionable release blockers |

[`release/mobile-release-evidence.example.json`](release/mobile-release-evidence.example.json) is a tracked all-`not-run` template. The release gate fails closed until an operator supplies measured private evidence (`release/mobile-release-evidence.json`) and independent verifier attestation (`release/mobile-release-attestation.json`), both gitignored.

## Takosumi Handoff & Deep-Link Format

### Takosumi App Install Roundtrip

Tapping **Start with Takosumi** (**Takosumiで始める**) — or supplying a custom `https://<origin>` under **Use another Takosumi** (**別の Takosumi を使う**) — generates a single-use 192-bit `handoff_nonce` (30-minute TTL) and opens the HTTPS install URL through the OS URL handler (`openSystemUrl`, never an in-app browser sheet) so iOS Universal Links and Android App Links route to the Takosumi app when installed or fall back to the system browser otherwise:

```text
https://app.takosumi.com/install
  ?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fyurumeet.git
  &path=deploy%2Ftakoform-edge-v1
  &product=yurumeet
  &return_uri=yurume%3A%2F%2Fconnect
  &handoff_nonce=<nonce>
```

After deploying or selecting an existing Yurumeet server, Takosumi returns via:

```text
yurume://connect?host_url=<encoded-https-origin>&product=yurumeet&handoff_nonce=<nonce>
```

Note that Takosumi echoes back the catalog product key `yurumeet` while the app's own client key and custom URL scheme are `yurume` (`acceptedConnectProducts: ["yurume", "yurucommu", "yurumeet"]`). The client verifies scheme (`yurume`), action (`connect`), parameter uniqueness, accepted product key, HTTPS origin, and constant-time one-time `handoff_nonce` match, then discovers `/.well-known/yurucommu` and enforces `client.yurume.messages.v1`. Sign-in is never automatic. Transient post-deploy discovery errors retain the host and pending nonce for explicit retry.

### Connect & Screen Deep Links

When Takosumi opens this app as a screen's native client (`com.yurumeet`, scheme `yurume`, catalog product `yurumeet`), it sends:

- `yurume://connect?host_url=<origin>`
- `yurume://connect?host_url=<origin>&product=yurumeet`

Behavior:
- Signed out: discovers the server and stops before sign-in.
- Signed in to another server: keeps the active session usable and shows the target as another host so the user explicitly chooses to switch or sign in to add it.
- Signed in to the same server: opens the app without prompting or re-discovering.

Screen links (`yurume://open?path=/…`, optionally with `host_url=`, or `yurume://open?url=https://<server>/…`) accept only absolute same-origin paths (`<= 2,048` characters, no whitespace/control bytes, no cross-origin escapes such as `//host` or `/\host`, ASCII-only parameter names, and best-effort refusal of credential-named parameters including `code`):

- `/` (including `/?tab=talk`): opens the talk screen.
- Any other screen: stays on the talk screen with an in-app notice and never opens an unauthenticated external browser.

Notification taps resolve `/api/dm/notification-target` as the signed-in account (never guessing peers from event or object IDs), wait for the authenticated home and foreground view, cancel when backgrounded with explicit retry on return, and never leak credentials across sessions. Universal Links / App Links on a publisher domain are not yet set up until store IDs exist.

## In-App Contracts & Recovery Guarantees

- **Startup & retry**: Startup read failures display a generic error with explicit deduplicated **Retry** without raw exceptions or treating read failure as an empty saved-account list. Replacement launch listeners wait for confirmed cleanup of the prior listener.
- **Request budgets & cancellation**: API requests enforce a 15-second budget through response-body consumption (with 20 MiB image and 40 MiB video buffering caps on authenticated host media reads, refusing redirects). Leaving a conversation, backgrounding, or switching accounts/endpoints cancels stale work and fences late replies.
- **Conversations, history, & observed read receipts**:
  - Conversations open with the latest 50 messages, prepend older history via timestamp+ID cursors, and fill burst gaps explicitly.
  - Requires family Core schema `0037` and `read-observed/init` + `read-observed` v1; submits only viewport-visible message IDs (max 50 / 32 KiB per batch) and never falls back to whole-conversation timestamp `/read`.
- **Drafts, edits, attachments, & uncertain sends**:
  - Supports up to 8 photo/video attachments per message (attachment-only sends allowed), inline DM and group message editing/deletion (conditional revision + single-message readback), and incoming message request triage (`/api/dm/requests/reject-pending`, fail closed on older hosts).
  - Persists compose and edit drafts in account-scoped secure storage (150 ms debounce, partitioned by host, saved row, verified actor, and API root) with pre-send checkpointing so unknown outcomes never auto-resend and require explicit readback confirmation.
  - Snapshots older than 7 days require explicit read-only review before restore; current-format, same-scope corrupt snapshots expose explicit reviewed discard without touching other scopes. Account removal retires only that row with durable cleanup retry.
- **Android Back**: Dispatches to active dialogs, editors, search, conversations, or request lists without cancelling uncertain sends or losing drafts; removes its listener at the root talk list to restore default OS Back, with explicit retry on listener failure.

> Note: Source and portable tests verify client logic and HTTP fixtures; real-device OS behavior, Stronghold/Keystore lifecycle, OIDC IdP integration, APNs/FCM push delivery, and store signing/distribution require separate native qualification.

## Push Notification Gateway

Set `VITE_YURUMEET_NOTIFICATION_PUSHER_GATEWAY_URL` at build time only to the public notification pusher gateway URL when a host does not advertise one dynamically. APNs/FCM credentials remain exclusively gateway-owned and are never bundled into the app.
