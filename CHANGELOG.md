# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing yet.

## [4.2.1] - 2026-12-26

### Fixed

- Input that a typed client sends while the proxy is still connecting to the
  game now reaches the game, in order, once the connection is up. It used to
  be dropped silently, for up to four seconds with a game that ignores the TLS
  attempt. At most 64 KiB is held; more is refused with an `input_refused`
  error.

### Changed

- Update the ws runtime dependency from 8.23.2 to 8.23.3.
- Update development tools and pinned CI actions.

## [4.2.0] - 2026-12-17

### Changed

- Typed sessions now accept MSP (MUD Sound Protocol) when the MUD offers it.
  The proxy used to refuse, so games such as Alter Aeon left sound off until
  the player turned it on by hand. Clients must strip `!!SOUND(...)` and
  `!!MUSIC(...)` lines from the text.
- The native systemd deployment now targets Debian 13 (DigitalOcean
  `debian-13-x64`) instead of Ubuntu 26.04. Ubuntu's kernel was still
  unpatched for CVE-2026-98432 more than two weeks after Debian shipped
  DSA-6568-1. The acceptance harness, provider-evidence schema, and security
  baseline name the new host, and a contract test keeps the three in step.
  The baseline's figures come from an offline analysis with Debian's systemd
  257 and still need a live measurement run on a clean Droplet.
- New runbook, `docs/deployment/ubuntu-to-debian-move.md`, for moving the
  running native deployment from its Ubuntu 26.04 Droplet to Debian 13. It
  reuses the cutover gates, stops the old service before its edge so the v4
  shutdown flush is the last write, keeps the old host's intact store rather
  than restoring an older safety copy on early failure, reissues TLS on the
  new host, and isolates the old Droplet during retention.
- The deployment docs cover unattended security upgrades and kernel reboots
  on Debian, and no longer suggest installing `gh` from apt in the cutover
  runbook, which contradicted the systemd guide.
- Update the ws runtime dependency from 8.22.1 to 8.23.2.
- Update development tools and pinned CI and release actions.

## [4.1.1] - 2026-11-21

The `v4.1.0` tag points at the wrong commit and was never released; the
release workflow refused it because its `package.json` still said 4.0.1.
Release tags are immutable, so this release is 4.1.1.

### Added

- Opt-in live MSDP forwarding for the Erion soundpack. A client sends
  `{"type":"erionSoundpack","enabled":true}`; the proxy then asks the MUD to
  `REPORT` `TELLSOUND` and forwards each MSDP subnegotiation to opted-in
  clients as `{"type":"erionMSDP","payload":"<base64>"}`. Opt-in belongs to
  the WebSocket, not the session: a client that reconnects and resumes must
  send `erionSoundpack` again. The proxy withdraws the subscription
  (`UNREPORT`) when no opted-in client remains. These frames are live-only:
  they carry no sequence number and are not replayed on resume.
- `session` and `resumed` responses advertise the `erionSoundpack`
  capability.

### Changed

- Update runtime dependencies: cbor-x 1.6.8 to 1.6.9 and ws 8.22.0 to 8.22.1.
- Update development tools and pinned CI and release actions.

## [4.0.1] - 2026-10-26

### Security

- Update Zod to 4.6.7, including bounds checks before validating oversized
  collections to prevent memory exhaustion.
- Update cbor-x to 1.6.8, including nested-array allocation limits and decoder
  error handling fixes for malformed CBOR data.

### Changed

- Update runtime dependencies: cbor-x 1.6.5 to 1.6.8, ws 8.21.3 to 8.22.0,
  and Zod 4.4.3 to 4.6.7.
- Update development tools and pinned CI and release actions.

### Fixed

- Correct the legacy protocol documentation: server-to-client frames are
  always deflated, independently of upstream MCCP negotiation.

## [4.0.0] - 2026-08-20

First public release. Version numbers below 4.0.0 exist only in this
repository's history and were never published, so there is no migration path
from a public predecessor and no migration guide.

### Added

- **Target policy** via `TARGET_MODE`: `fixed` (default, one configured
  target), `allowlist` (exact operator entries), and `arbitrary`
  (client-chosen, and refuses to start without both an allowed-port list and
  enforced authentication).
- **Reserved-network rejection and DNS-rebinding protection** in `arbitrary`
  mode. Hostnames resolve once and the proxy dials the validated address.
- **Shared-secret authentication** (`AUTH_MODE=shared-secret`) with
  constant-time comparison and bounded failed-attempt tracking.
- **Origin policy** via `ALLOWED_ORIGINS`, with wildcards rejected at startup.
- **Trusted-proxy handling** via `TRUSTED_PROXY_CIDRS`. Forwarded headers are
  ignored unless the immediate peer is inside the list.
- **Upstream TLS** via `MUD_TLS_MODE`: `plain`, `prefer` (default), or
  `required`. One shared transport serves both wire protocols.
- **Resource limits**: per-device, per-IP, and global session caps; pending-dial
  reservations; per-connection and per-address message rates; Telnet
  subnegotiation and replay-buffer byte caps; heartbeat reclamation.
- **Ordered shutdown** with an absolute deadline, and `/health` reporting
  `draining` with a 503 while it runs.
- **Log redaction** of configured secrets, and neutralisation of control
  sequences in client-supplied values.
- **Optional App Attest and APNS support**, disabled unless fully configured.
  App Attest is experimental and has not had independent cryptographic review.
- **Supported deployments**: Docker Compose with Caddy, and Bun + systemd with
  a hardened unit. Multi-arch images published to GHCR with build provenance
  and an SBOM.
- **Documentation**: [security model](docs/security.md),
  [operations guide](docs/operations.md), and a
  [configuration reference](docs/configuration.md) that CI keeps in step with
  the source.

### Changed

- **Bun is pinned** to the version in `.bun-version`, enforced across package
  metadata, CI, and the container image.
- **Inbound TLS is the edge's job** in both supported topologies. The
  application listens plaintext on loopback or an internal network, and
  `INBOUND_TLS_MODE=off` on a non-loopback address requires explicit
  acknowledgement.
- Public documentation now follows the
  [Google developer documentation style guide](https://developers.google.com/style):
  sentence-case headings, second person, active voice, present tense, American
  spelling, and its word list. `docs/MOCK_MUD.md` is renamed to
  `docs/mock-mud.md` to match the guide's filename rules; update any bookmark
  to the old path. Three factual defects were corrected on the way: an
  unresolved git merge conflict committed into the mock MUD guide, a claim in
  `docs/artifact-policy.md` that the audit script ignores ESLint advisories
  (it carries no ignore list, and ESLint was removed), and a stale caveat in
  `docs/deployment/images.md` that the Compose stack might not exist in a
  checkout.

- Refusals at the WebSocket upgrade now record a reason in the log. A rejected
  Origin names the value that was received — the usual cause is one that is
  nearly right, a trailing slash or `http` for `https` — and a missing Origin
  is reported distinctly, because the two have different fixes. Draining
  refusals log too. Previously an operator saw the upgrade request and then
  silence, while the client was told `1008 403 Forbidden`, so the person who
  could fix the configuration knew less than the person hitting it.

- **Connections refused at the WebSocket upgrade now close with a WebSocket
  close code instead of an HTTP status.** `1008` for a refusal that retrying
  will not fix (`401 Unauthorized`, `403 Forbidden`), `1013` for a temporary
  one worth retrying after a wait (`429 Too Many Requests`,
  `503 Service Unavailable`); the reason string carries the corresponding HTTP
  status. Clients that inspected the handshake status must read `event.code`
  and `event.reason` instead. This is not a preference: the proxy runs on Bun,
  which discards writes to the upgrade socket, so the status line never
  reached clients at all — every refusal arrived as a bare connection reset,
  indistinguishable from a crash. See `docs/protocols.md`.
- APNS failure diagnostics are written once, to stderr. They were written to
  both stdout and stderr so that PM2 setups showing only one stream still
  captured them. Both supported topologies capture stderr — journald under
  systemd, the json-file driver under Compose — so the second write only
  duplicated every failure.
- App Attest certificate subjects are neutralised before being logged. The
  subject is client-supplied and was stripped of newlines only, leaving ANSI
  and cursor-movement sequences intact in a warning that fires precisely when
  the certificate is not the expected Apple one.

### Removed

Six configuration variables were retired. Each **aborts startup** when set,
naming its replacement, rather than being silently ignored — a silently ignored
security setting is a protection that disappears without anyone noticing.

| Retired                            | Use instead                                                      |
| ---------------------------------- | ---------------------------------------------------------------- |
| `ONLY_ALLOW_DEFAULT_SERVER`        | `TARGET_MODE=fixed` (default), or `allowlist` / `arbitrary`      |
| `DISABLE_TLS`                      | `INBOUND_TLS_MODE=off` (loopback only)                           |
| `ALLOW_INSECURE_PRODUCTION_NO_TLS` | `INBOUND_TLS_MODE=off` plus `ALLOW_INSECURE_INBOUND_NO_TLS=true` |
| `TRUST_PROXY`                      | `TRUSTED_PROXY_CIDRS`                                            |
| `ALLOW_MTLS_FALLBACK`              | `AUTH_MODE=shared-secret` for clients that cannot attest         |
| `MTLS_CLIENT_CA_PATH`              | Removed with the above; client certificates are not requested    |

- **PM2** was removed from the supported deployment matrix. The native path is
  systemd.
- **MCCP negotiation, which never worked.** The flag gating it was declared
  and never assigned, so the branch answering `IAC WILL MCCP2` was
  unreachable. The diagnostics surface nevertheless reported
  `protocols.mccp: true` for every connection older than the 12-second
  negotiation timeout. Both that field and `compressed` — which was likewise
  permanently zero once the dead branch was gone — are removed from the
  diagnostics payload. Traffic to the MUD was never compressed, so nothing
  about the data path changes.
- `ecosystem.config.cjs`. PM2 was removed from the supported deployment matrix
  in 4.0.0; the file was the last thing in the repository that could be
  mistaken for a supported path.

### Fixed

- Legacy connections honour `MUD_TLS_MODE`. `required` previously fell back to
  plaintext on the legacy path.
- An upstream dial that never completes no longer holds connection capacity
  for the life of the process.
- A frame the client has already acknowledged is no longer replayed on resume.

[unreleased]: https://github.com/AndrewGoldfinch/mud-web-proxy/compare/v4.2.1...HEAD
[4.2.1]: https://github.com/AndrewGoldfinch/mud-web-proxy/compare/v4.2.0...v4.2.1
[4.2.0]: https://github.com/AndrewGoldfinch/mud-web-proxy/compare/v4.1.1...v4.2.0
[4.1.1]: https://github.com/AndrewGoldfinch/mud-web-proxy/compare/v4.0.1...v4.1.1
[4.0.1]: https://github.com/AndrewGoldfinch/mud-web-proxy/compare/v4.0.0...v4.0.1
[4.0.0]: https://github.com/AndrewGoldfinch/mud-web-proxy/releases/tag/v4.0.0
