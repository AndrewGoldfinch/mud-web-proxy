# Move production from Ubuntu 26.04 to Debian 13

## Scope

Production runs the native systemd layout on an Ubuntu 26.04 Droplet. This
runbook moves it to a fresh Debian 13 Droplet (`debian-13-x64`). On 2026-11-02,
Ubuntu's kernel was still unpatched for CVE-2026-98432, a remotely triggerable
use-after-free in IPv4 TCP SYNACK handling (CVSS 9.8). Debian had shipped the
fix in DSA-6568-1, kernel `6.12.113-1`, on 2026-10-16. Ubuntu has since
published a fix for its generic kernel in `7.0.0-43.43`.

Only the operating system and the Droplet change:

| Stays the same                                    | Changes                                   |
| ------------------------------------------------- | ----------------------------------------- |
| Release version and Bun runtime                   | Droplet, kernel, systemd 259 → 257, glibc |
| `/etc/mud-web-proxy.env` (except rotated secrets) | TLS certificate and key (reissued)        |
| Rendered `/etc/caddy/Caddyfile`                   | `mud-web-proxy` numeric UID and GID       |
| App Attest store contents                         | Secrets you choose to rotate (see below)  |

This is **not** a runtime migration. The 2026-08-02 cutover was rolled back
because it also moved from Node to Bun, nobody treated it as a runtime change,
and no rehearsal exercised App Attest under Bun. Here both sides run the same
Bun, so don't upgrade the release in the same window. Install the version
the old host runs, and upgrade later as a separate change.

This page reuses the gates in
[New-Droplet production cutover](new-droplet-cutover.md) rather than copying
them. Where it says to run a block from that runbook, run it unchanged, with
the variable values given here. Where the two disagree, this page wins for this
move, because that runbook assumes a legacy PM2 source host.

Keep production hostnames, addresses, Droplet IDs, and secret values out of
this repository, as before.

## Hard prerequisites

Apply [the Ubuntu kernel fix](#verify-the-running-ubuntu-kernel) while
preparing Debian acceptance. If patching requires a reboot, schedule it on
the old host independently of the migration window.

Don't schedule the window until all of these hold:

1. **Debian 13 host acceptance passed on real Droplets.** Run the measure and
   verify procedures in [Systemd acceptance](systemd-acceptance.md) on two
   clean `debian-13-x64` Droplets. Commit the measured
   `tests/deployment/systemd-security-baseline.json`. The committed file must
   no longer carry a `provenance` field, because that field marks the offline
   estimate used before any live run.
2. **No evidence that the old host was compromised.** It sat exposed to a
   remote root-level kernel bug, and a working exploit was reported. If logs,
   unexpected processes, unfamiliar SSH keys, or unexplained App Attest
   entries suggest an intrusion, stop. Handle it as an incident, not a move.
3. **A decision on every secret in the [rotation table](#secret-rotation).**
   Record each decision in the private record.

## Verify the running Ubuntu kernel

On the Ubuntu host, identify the running kernel flavor and image package
version:

```bash
running="$(uname -r)"
printf '%s\n' "$running"
dpkg-query -W -f='${Package} ${Version} ${source:Package}\n' "linux-image-$running"
```

Use the Ubuntu 26.04 row for that kernel flavor in the
[Ubuntu security tracker](https://ubuntu.com/security/CVE-2026-98432). For
`-generic`, use the `linux` row and compare the image package version with
`dpkg --compare-versions "$version" ge 7.0.0-43.43`, where `version` is the
reported package version. For other flavors, use their own published fixed
version. If the signed image package is absent, identify the installed
package that provides the running image and verify its version against the
matching tracker row.

Install the fixed image for the host's flavor, reboot, and repeat the check.
Record the running release, package version, and tracker entry in the
private record. Require this check to pass before restoring public traffic to
Ubuntu on either recovery path.

## Read the old host

Run this read-only block at planning time, and again at the start of the
window. Record the output in the private record.

```bash
OLD_HOST=production-old
: "${OLD_HOST:?}"
ssh "$OLD_HOST" 'sudo bash -s' <<'EOF'
set -euo pipefail
. /etc/os-release
echo "os=$ID $VERSION_ID kernel=$(uname -r)"
current="$(readlink -e /opt/mud-web-proxy/current)"
echo "current=$current"
echo "version=$(cat "$current/VERSION")"
previous_record="$(cat /var/lib/mud-web-proxy-deploy/previous-release)"
if [[ -z "$previous_record" ]]; then
  echo "previous="
elif [[ "$previous_record" =~ ^releases/([A-Za-z0-9][A-Za-z0-9._-]*)$ ]]; then
  echo "previous=${BASH_REMATCH[1]}"
else
  echo "previous-release record is malformed: $previous_record" >&2
  exit 1
fi
pid="$(systemctl show -p MainPID --value mud-web-proxy)"
[[ "$pid" =~ ^[1-9][0-9]*$ ]]
cwd="$(readlink -e "/proc/$pid/cwd")"
exe="$(readlink -e "/proc/$pid/exe")"
echo "cwd=$cwd"
echo "exe=$exe"
if [[ "$cwd" != "$current" || "$exe" != "$(readlink -e "$current/runtime/bin/bun")" ]]; then
  echo "the running process is not the release current names" >&2
  exit 1
fi
echo "proxy=$(systemctl is-active mud-web-proxy) caddy=$(systemctl is-active caddy)"
stat -c 'store=%u %g %a %s bytes' /var/lib/mud-web-proxy/attested-keys.json
systemctl list-unit-files 'mud-web-proxy*' --no-legend
EOF
ssh "$OLD_HOST" 'sudo cat /var/lib/mud-web-proxy/attested-keys.json' |
  jq -er '"keys=\(length)"'
```

The key count runs on the workstation, because `jq` may not be installed on
the old host.

The block exits nonzero unless the running process is the release `current`
names: its working directory must be that release, and its executable must be
that release's Bun. The unit's `WorkingDirectory` is the `current` symlink,
which systemd resolves at start, so the process keeps the old directory if
`current` was swapped without a restart.
[Atomic current-link activation](systemd.md#atomic-current-link-activation)
allows exactly that state. Reading `current` alone would then report a release
that isn't running, and this move would quietly upgrade the application too.
If the check fails, stop and find out what is running. The `exe` check also
exists because `ps` once reported the wrong runtime.

The `previous-release` record stores `releases/<version>`, but activation
accepts only the bare version, so the block prints `previous` without the
prefix. An empty `previous` means the old host has no retained rollback
release.

The store line should read `<uid> <gid> 600`. The UID and GID are whatever
`systemd-sysusers` picked on that host. The new host will almost certainly pick
different numbers, which is fine: every install step on the new host sets
ownership by name, and the reverse transfer uses the recorded old numbers.

## Private record

Keep the list in
[New-Droplet production cutover](new-droplet-cutover.md#private-cutover-record),
with these differences:

- **Old App Attest path:** fixed at `/var/lib/mud-web-proxy/attested-keys.json`.
- **Old supervisor and ingress commands:** these are now the standard native
  units. Disable both at cutover, then stop `mud-web-proxy` before `caddy`.
  Recovery re-enables both in the same order.
- **Add:** the old host's release version, `previous` value (without the
  `releases/` prefix), and Bun runtime path, as read above.
- **Add:** the exact command that moves the old Droplet onto an
  administrative-only Cloud Firewall, and the command that reverses it. See
  [Retention](#retention-and-deletion).
- **Add:** each secret-rotation decision, and who revokes the old APNS key
  and when.
- **Drop:** the `lastUsedAt` compatibility claim for a v3.1.0 rollback
  target. The rollback target is the old host running the same v4 release.

## Secret rotation

The old host's secrets were on a machine exposed to a remote root-level bug.
Without evidence of compromise this is hygiene, not a response. Rotate what is
invisible to users, and decide the rest explicitly.

| Secret                                            | Recommendation                                                                                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TLS private key                                   | Rotated automatically. The new host's Caddy issues its own certificate. Don't copy `/var/lib/caddy` from the old host.                                                                                                   |
| APNS signing key (`APNS_KEY_PATH`, `APNS_KEY_ID`) | Rotate. Create a new key in the Apple Developer account and install it on the new host only. Revoke the old key when the old Droplet is deleted, not before: rollback runs the old host with the old key.                |
| `ADMIN_TOKEN`, `APNS_TEST_SECRET`                 | Rotate. Only operators hold them. Update anything that calls the diagnostics or push-test endpoints.                                                                                                                     |
| `PROXY_SHARED_SECRET`                             | Only when `AUTH_MODE=shared-secret` and every client holding it can be updated. Otherwise record the decision not to rotate it.                                                                                          |
| App Attest store                                  | Not a secret: it holds device public keys and counters, and it moves unchanged. A root-level intruder could have added entries, and nothing in the store tells those apart. This is the residual risk of prerequisite 2. |

## Pre-stage the new host

Before the window:

1. Create the Droplet, firewall, monitoring, prerequisites, and patching
   exactly as steps 1 to 4 of
   [Pre-stage the new host](new-droplet-cutover.md#pre-stage-the-new-host)
   describe. Use the same datacenter as the old Droplet if production uses a
   Reserved IP.
2. Confirm the running kernel carries the CVE-2026-98432 fix. Reboot first if
   `/var/run/reboot-required` exists:

   ```bash
   set -euo pipefail
   running="$(uname -v | sed -nE 's/.*Debian ([^ ]+) .*/\1/p')"
   [[ -n "$running" ]]
   dpkg --compare-versions "$running" ge 6.12.113-1
   echo "running Debian kernel $running"
   ```

3. Install the old host's `version` release, and its `previous` release when
   that value is non-empty, each with its own `.bun-version` runtime. Follow
   [Install a release](systemd.md#install-a-release). Download each bundle from
   GitHub and verify its checksum and provenance. **Never copy `/opt` from the
   old host.** The published bundle can be verified; files from an exposed
   host can't.
4. Install the identity, unit, and Caddy package as
   [Install the native operator files](systemd.md#install-the-native-operator-files)
   describes, up to the point where it renders the environment and Caddyfile.
   Skip that rendering step. Steps 5 and 6 replace it.
5. Bring the environment across through private staging, apply the rotations
   you decided on, and check that no variable was dropped. Run this from the
   administrative workstation:

   ```bash
   set -euo pipefail
   umask 077
   : "${OLD_HOST:?}"
   NEW_HOST=production-new
   STAGING_DIR="$PWD/cutover-private"
   : "${NEW_HOST:?}"
   : "${EDITOR:?}"
   mkdir -p "$STAGING_DIR"
   chmod 0700 "$STAGING_DIR"
   [[ "$(stat -c '%a' "$STAGING_DIR")" == "700" ]]

   OLD_ENV="$STAGING_DIR/mud-web-proxy.env.old"
   NEW_ENV="$STAGING_DIR/mud-web-proxy.env.new"
   ssh "$OLD_HOST" 'sudo cat /etc/mud-web-proxy.env' >"$OLD_ENV"
   cp -- "$OLD_ENV" "$NEW_ENV"
   "$EDITOR" "$NEW_ENV"   # rotated values only; change nothing else

   diff <(grep -E '^[A-Z_]+=' "$OLD_ENV" | cut -d= -f1 | sort) \
     <(grep -E '^[A-Z_]+=' "$NEW_ENV" | cut -d= -f1 | sort)

   REMOTE_TEMP="$(ssh "$NEW_HOST" 'sudo mktemp /root/.mud-web-proxy.env.XXXXXX')"
   ssh "$NEW_HOST" "sudo tee '$REMOTE_TEMP' >/dev/null" <"$NEW_ENV"
   ssh "$NEW_HOST" \
     "sudo install -o root -g mud-web-proxy -m 0640 '$REMOTE_TEMP' /etc/mud-web-proxy.env &&
      sudo rm -f -- '$REMOTE_TEMP'"
   [[ "$(ssh "$NEW_HOST" "sudo sha256sum /etc/mud-web-proxy.env" | awk '{print $1}')" \
     == "$(sha256sum "$NEW_ENV" | awk '{print $1}')" ]]
   [[ "$(ssh "$NEW_HOST" "sudo stat -c '%a %U:%G' /etc/mud-web-proxy.env")" \
     == "640 root:mud-web-proxy" ]]
   ```

   `diff` must print nothing. In particular, `TARGET_MODE`,
   `ARBITRARY_ALLOWED_PORTS`, and the App Attest settings must survive
   unchanged. See
   [Carry the target policy across unchanged](new-droplet-cutover.md#carry-the-target-policy-across-unchanged).

   If APNS is enabled, install the key file at the path `APNS_KEY_PATH` names,
   `0640 root:mud-web-proxy`. Use the new key if you rotated it. Otherwise copy
   the old file through the same staging directory.

6. Copy the old host's rendered `/etc/caddy/Caddyfile` the same way. Install it
   `0644 root:root`, run `caddy validate --config /etc/caddy/Caddyfile`, and
   leave Caddy stopped. Then run the ownership and mode check that ends
   [Install the native operator files](systemd.md#install-the-native-operator-files).
7. If the old host runs the release canary timer, install it the same way. See
   [Release canary](systemd.md#release-canary).
8. Activate the releases **without starting anything**: run only
   [Atomic current-link activation](systemd.md#atomic-current-link-activation),
   with `RELEASE_VERSION` set to the bare identifiers read above. When
   `previous` is non-empty, activate it first (an initial activation), then
   `version`. The new host's `previous-release` then matches the old host's,
   and [Offline rollback](systemd.md#offline-rollback) works on day one. When
   `previous` is empty, activate only `version`. The record stays empty, as it
   is on the old host, and production acceptance still requires a tested
   retained rollback release. Then
   confirm that both services are still `inactive`, using the check in
   step 6 of
   [Pre-stage the new host](new-droplet-cutover.md#pre-stage-the-new-host).
9. Take the App Attest safety copy. Run
   [Take the App Attest safety copy](new-droplet-cutover.md#take-the-app-attest-safety-copy)
   with:

   ```bash
   OLD_KEYS_PATH=/var/lib/mud-web-proxy/attested-keys.json
   STAGING_DIR="$PWD/cutover-private"
   ```

10. Prepare routing as
    [Prepare public routing](new-droplet-cutover.md#prepare-public-routing)
    describes. A Reserved IP is strongly preferred. The new certificate is
    issued over HTTP-01, so it can't be issued until traffic for the hostname
    reaches the new host. A Reserved IP makes that a seconds-long gap. With
    DNS, the gap is at least one TTL.

## Cutover window

Announce the window. Every session disconnects.

### 1. Stop the old service first, then its edge

Disable both units before stopping either, so a reboot during cutover
cannot restart the old services while clients still have its address cached.

This order differs from the legacy runbook on purpose. v4's shutdown makes the
service unready, drains, sends clients `1001 Server restarting`, closes the
listener, and **then** flushes the App Attest store. Stopping the proxy while
Caddy is still up lets clients receive that close frame. Once the proxy is down,
nothing else writes the store.

```bash
set -euo pipefail
: "${OLD_HOST:?}"
STOP_EPOCH="$(date -u +%s)"
ssh "$OLD_HOST" \
  'sudo systemctl disable mud-web-proxy caddy &&
   [[ "$(systemctl is-enabled mud-web-proxy)" == disabled ]] &&
   [[ "$(systemctl is-enabled caddy)" == disabled ]] &&
   sudo systemctl stop mud-web-proxy &&
   ! systemctl is-active --quiet mud-web-proxy'
# src/shutdown.ts logs `shutdown: ${reason}`, where reason is `completed` or
# `deadline`. Only `completed` guarantees the flush step ran to the end.
SHUTDOWN_LOG="$(
  ssh "$OLD_HOST" \
    "sudo journalctl -u mud-web-proxy --since '@$STOP_EPOCH' --no-pager -o cat"
)"
[[ "$SHUTDOWN_LOG" == *"shutdown: completed"* ]]
[[ "$SHUTDOWN_LOG" != *"flush attested keys failed"* ]]
ssh "$OLD_HOST" \
  'sudo systemctl stop caddy &&
   ! systemctl is-active --quiet caddy'
APP_ATTEST_STOP_TIME="$(ssh "$OLD_HOST" 'date -u +%s')"
```

If the shutdown checks fail, the store may be missing the last few seconds of
registrations. Stop the cutover, [verify the running Ubuntu kernel](#verify-the-running-ubuntu-kernel),
then run `systemctl enable --now mud-web-proxy` followed by
`systemctl enable --now caddy`. Confirm health and reschedule.

### 2. Copy and install the final store

Set `APP_ATTEST_TRANSFER_POLICY=v4` and keep `APP_ATTEST_STOP_TIME` from step
1 in the same shell. Run the post-stop copy (step 4 of
[Cutover window](new-droplet-cutover.md#cutover-window)), then the install,
start, and loopback-health block that follows it, with the same
`OLD_KEYS_PATH`, `STAGING_DIR`, and `NEW_HOST`. Skip that runbook's steps 1 to 3. The previous section replaced them.

The install block starts Caddy alongside the proxy. Caddy's first ACME attempt
fails because the hostname still routes to the old host. That is expected and
harmless, since no public traffic reaches the new host yet.

If either block exits nonzero, go to
[Failure before routing](#failure-before-routing).

That install block starts both services but doesn't enable them, and neither
did the pre-stage. Once it exits zero, enable them, so a reboot doesn't leave
production down:

```bash
set -euo pipefail
: "${NEW_HOST:?}"
ssh "$NEW_HOST" \
  'sudo systemctl enable mud-web-proxy caddy &&
   [[ "$(systemctl is-enabled mud-web-proxy)" == enabled ]] &&
   [[ "$(systemctl is-enabled caddy)" == enabled ]]'
```

### 3. Route, then let Caddy issue

Run the recorded routing-forward command. Then restart Caddy, so that it
retries issuance immediately instead of waiting out its backoff, and wait for a
publicly trusted certificate:

```bash
set -euo pipefail
: "${NEW_HOST:?}"
: "${PROXY_HOSTNAME:?}"
ssh "$NEW_HOST" 'sudo systemctl restart caddy'
for _ in $(seq 1 36); do
  curl --fail --silent --max-time 5 \
    "https://$PROXY_HOSTNAME/health" >/dev/null && break
  sleep 5
done
curl --fail --silent --show-error "https://$PROXY_HOSTNAME/health"
```

The final `curl` validates the certificate against the system trust store, so a
zero exit means real issuance, not a self-signed fallback. If it still fails
after three minutes, read `journalctl -u caddy` on the new host. The usual
causes are port 80 closed in the Cloud Firewall, or routing not having moved.
With DNS routing, pin the check to the new address with
`--resolve "$PROXY_HOSTNAME:443:<new address>"`. Caddy itself still depends on
Let's Encrypt seeing the new record.

### 4. Accept

Apply every gate in [Acceptance](new-droplet-cutover.md#acceptance) unchanged,
including `missing == 0` from
[Prove that the store actually moved](new-droplet-cutover.md#prove-that-the-store-actually-moved),
with one reading of the key-count bullet. The unchanged-count check is the
post-start count in the step 2 install block, which ran before routing moved.
After routing, a new device can register, so the store may grow. Don't fail
acceptance on a higher count. Preservation is proven by `missing == 0`, not
by the total.
That proof matters as much here as it did before: registration stays open, so a
host with an empty store looks healthy.

Then run
[Production resource observation](new-droplet-cutover.md#production-resource-observation).
This is the first production traffic on Debian 13 and systemd 257, so treat the
24-hour reading as a gate, not paperwork.

## Failure before routing

Stop and disable both new services and confirm they are inactive before
touching the old host:

```bash
: "${NEW_HOST:?}"
ssh "$NEW_HOST" \
  'sudo systemctl disable --now mud-web-proxy caddy &&
   ! systemctl is-active --quiet mud-web-proxy &&
   ! systemctl is-active --quiet caddy'
```

Unlike v3.1.0, v4 writes the store atomically and flushes it on a clean stop,
so after step 1 the old host's live file is normally intact and newer than the
safety copy. Restoring the safety copy over it would discard every registration
made since that copy. Check the live file first.

A key count can't decide this. The service evicts keys idle for 90 days on
every registration and at load, so a valid live store can hold fewer keys than
the safety copy. The check below instead lists the safety-copy keys that are
missing from the live file and that eviction can't explain: keys active within
the last 90 days. An unparseable timestamp counts as recent, as it does in the
service. It also rejects a store with any entry that fails the service's entry
schema, because `loadAttestedKeys` silently drops such an entry, so its key ID
would vanish at the next start.

```bash
set -euo pipefail
: "${OLD_HOST:?}"
: "${STAGING_DIR:?}"
SAFETY_STORE="$STAGING_DIR/attested-keys.pre-stop.json"
LIVE_STORE="$STAGING_DIR/attested-keys.live-check.json"
VALID_ENTRY='def valid: . as $e | type == "object"
  and (.publicKey | type) == "string"
  and (.signCount | type) == "number"
  and (.registeredAt | type) == "string"
  and (["alternatePublicKey", "lastUsedAt", "lastAssertedAt"]
    | all(. as $f | ($e | has($f) | not) or ($e[$f] | type) == "string"));'
MISSING_FILTER='
  def activity: (.lastUsedAt // .registeredAt) as $t
    | try ($t | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) catch now;
  $cur[0] as $c
  | [ $base[0] | to_entries[] | .key as $k
      | select(($c | has($k)) | not)
      | select(now - (.value | activity) <= 7776000)
      | $k ]'
jq -e 'type == "object"' "$SAFETY_STORE" >/dev/null
if ! ssh "$OLD_HOST" 'sudo cat /var/lib/mud-web-proxy/attested-keys.json' \
  >"$LIVE_STORE"; then
  echo "INCONCLUSIVE: could not read the old live store" >&2
  exit 2
fi
if ! jq -e 'type == "object"' "$LIVE_STORE" >/dev/null 2>&1; then
  echo "INVALID: old live store is not a JSON object" >&2
  exit 1
fi
MALFORMED="$(
  jq -c "$VALID_ENTRY [to_entries[] | select(.value | valid | not) | .key]" \
    "$LIVE_STORE"
)"
if [[ "$MALFORMED" != "[]" ]]; then
  echo "MALFORMED: live store has entries the service would drop: $MALFORMED" >&2
  exit 4
fi
MISSING="$(
  jq -nc --slurpfile base "$SAFETY_STORE" --slurpfile cur "$LIVE_STORE" \
    "$MISSING_FILTER"
)"
if [[ "$MISSING" != "[]" ]]; then
  echo "MISSING: live store lacks recently active keys: $MISSING" >&2
  exit 3
fi
echo "INTACT: old live store has $(jq length "$LIVE_STORE") keys"
```

Run it as its own script, because it ends with `exit`.

- **Exit 0 (`INTACT`):** leave the file alone.
- **Exit 2 (`INCONCLUSIVE`):** the read failed, which says nothing about the
  file. Fix SSH access and run the check again. Never restore on this result:
  if the live file is intact, the restore overwrites every registration and
  counter saved after the safety copy.
- **Exit 1 (`INVALID`):** a successful read proved the live file isn't a
  store. Run the restore block from
  [Failure before routing changes](new-droplet-cutover.md#failure-before-routing-changes)
  with `OLD_KEYS_PATH=/var/lib/mud-web-proxy/attested-keys.json`.
- **Exit 3 (`MISSING`):** the live file is a valid store but lacks keys that
  eviction doesn't explain. Don't restore: the safety copy would bring those
  keys back but overwrite every registration and counter saved after it.
  Leave the old service stopped and investigate. If the keys must come back,
  merge them in by hand with the newer entries winning
  (`jq -s '.[0] + .[1]' safety live`), and install the result with the same
  care as the restore block.
- **Exit 4 (`MALFORMED`):** the live file is an object, but some entries fail
  the service's schema, which suggests a hand edit or outside corruption.
  Don't restore or start the old service. Stop and investigate, as for
  `MISSING`.

Then [verify the running Ubuntu kernel](#verify-the-running-ubuntu-kernel).
On the old host run `systemctl enable --now mud-web-proxy`, wait for
`curl --fail http://127.0.0.1:6200/health`, run `systemctl enable --now caddy`, and
check public health and a complete session. Routing never moved, so nothing
else needs undoing.

## Rollback after routing

Before beginning rollback, [verify the running Ubuntu kernel](#verify-the-running-ubuntu-kernel)
while Debian is still serving. Keep traffic on Debian until the Ubuntu check
passes.

1. Stop and disable the new host's proxy, then its edge, and check that the
   shutdown flushed the store. Disabling both units keeps the Debian host
   from serving production traffic again if it reboots after rollback. This
   replaces the stop gate in
   [Infrastructure rollback](new-droplet-cutover.md#infrastructure-rollback),
   which checks only that the units are inactive:

   ```bash
   set -euo pipefail
   : "${NEW_HOST:?}"
   STOP_EPOCH="$(date -u +%s)"
   ssh "$NEW_HOST" \
     'sudo systemctl disable --now mud-web-proxy &&
      ! systemctl is-active --quiet mud-web-proxy'
   SHUTDOWN_LOG="$(
     ssh "$NEW_HOST" \
       "sudo journalctl -u mud-web-proxy --since '@$STOP_EPOCH' --no-pager -o cat"
   )"
   ssh "$NEW_HOST" \
     'sudo systemctl disable --now caddy &&
      ! systemctl is-active --quiet caddy'
   if [[ "$SHUTDOWN_LOG" == *"shutdown: completed"* &&
     "$SHUTDOWN_LOG" != *"flush attested keys failed"* ]]; then
     echo "new-host store flushed"
   else
     echo "FLUSH NOT CONFIRMED: record this before the reverse transfer" >&2
   fi
   ```

   Both units are stopped and disabled either way. If the flush isn't
   confirmed (for example, `ENOSPC`), the new host's file is its last
   successful save, and
   whatever the process held after that is gone with the process. Restarting
   the proxy can't bring it back. Record the gap in the private record and
   continue. Skipping the transfer would also lose every registration and
   counter the file does hold.

2. If the new host served public traffic, make sure its store still holds
   every key from the final snapshot it was installed from. The store does
   not only grow: eviction removes keys idle for 90 days, and a failed read at
   startup makes the service start empty and later save a store without the
   old keys. This block merges every final-snapshot key back in. A valid
   entry in the new store wins, because its counters are newer. A malformed
   one is replaced by its final-snapshot entry, since the service would drop it
   at load anyway. There is deliberately no age filter: the new host may have
   used a key after the snapshot, so the snapshot's timestamp can't prove the
   key aged out. Restoring a key that did age out is harmless, because the
   service applies the TTL and the key ceiling again at load:

   ```bash
   set -euo pipefail
   umask 077
   : "${NEW_HOST:?}"
   : "${STAGING_DIR:?}"
   FINAL_STORE="$STAGING_DIR/attested-keys.post-stop.json"
   NEW_KEYS_PATH=/var/lib/mud-web-proxy/attested-keys.json
   CHECK_STORE="$STAGING_DIR/attested-keys.rollback-check.json"
   MERGED_STORE="$STAGING_DIR/attested-keys.rollback-merged.json"
   VALID_ENTRY='def valid: . as $e | type == "object"
     and (.publicKey | type) == "string"
     and (.signCount | type) == "number"
     and (.registeredAt | type) == "string"
     and (["alternatePublicKey", "lastUsedAt", "lastAssertedAt"]
       | all(. as $f | ($e | has($f) | not) or ($e[$f] | type) == "string"));'
   ssh "$NEW_HOST" '! systemctl is-active --quiet mud-web-proxy'
   jq -e 'type == "object"' "$FINAL_STORE" >/dev/null
   ssh "$NEW_HOST" "sudo cat '$NEW_KEYS_PATH'" >"$CHECK_STORE"
   jq -e 'type == "object"' "$CHECK_STORE" >/dev/null
   jq -S -s "$VALID_ENTRY"' .[0] + (.[1] | with_entries(select(.value | valid)))' \
     "$FINAL_STORE" "$CHECK_STORE" >"$MERGED_STORE"
   CHANGED="$(
     jq -c -s '(.[0] | keys) as $m
       | [$m[] as $k | select(.[1][$k] != .[0][$k]) | $k]' \
       "$MERGED_STORE" "$CHECK_STORE"
   )"
   if [[ "$CHANGED" == "[]" ]]; then
     echo "new-host store already holds every final-snapshot key"
   else
     echo "restoring $(jq length <<<"$CHANGED") entries: $CHANGED"
     REMOTE_TEMP="$(ssh "$NEW_HOST" "sudo mktemp '$NEW_KEYS_PATH.XXXXXX'")"
     ssh "$NEW_HOST" "sudo tee '$REMOTE_TEMP' >/dev/null" <"$MERGED_STORE"
     ssh "$NEW_HOST" \
       "sudo chown mud-web-proxy:mud-web-proxy '$REMOTE_TEMP' &&
        sudo chmod 0600 '$REMOTE_TEMP' &&
        sudo mv -Tf -- '$REMOTE_TEMP' '$NEW_KEYS_PATH'"
     [[ "$(ssh "$NEW_HOST" "sudo sha256sum '$NEW_KEYS_PATH'" | awk '{print $1}')" \
       == "$(sha256sum "$MERGED_STORE" | awk '{print $1}')" ]]
   fi
   ```

   Record any restored entries in the private record. Then run the
   reverse-transfer block from the same section, with
   `OLD_KEYS_PATH=/var/lib/mud-web-proxy/attested-keys.json`. It restores
   ownership from the old host's recorded numeric UID and GID, which is what
   the old host needs.

3. If the old Droplet was already moved to the administrative-only firewall,
   reverse that first.
4. If you rotated `PROXY_SHARED_SECRET`, give the old host the new value
   before it starts. The proxy accepts exactly one secret, and clients updated
   during the move now send only the new one, so the old host's original
   value would lock them out. Change only that line. The old host keeps its
   own APNS key, which stays valid until deletion. Run this from the
   administrative workstation, with the staging files from pre-stage step 5:

   ```bash
   set -euo pipefail
   umask 077
   : "${OLD_HOST:?}"
   : "${STAGING_DIR:?}"
   OLD_ENV="$STAGING_DIR/mud-web-proxy.env.old"
   NEW_ENV="$STAGING_DIR/mud-web-proxy.env.new"
   ROLLBACK_ENV="$STAGING_DIR/mud-web-proxy.env.rollback"
   NEW_SECRET_LINE="$(grep -E '^PROXY_SHARED_SECRET=' "$NEW_ENV")"
   [[ "$(grep -cE '^PROXY_SHARED_SECRET=' "$OLD_ENV")" == 1 ]]
   [[ "$(wc -l <<<"$NEW_SECRET_LINE")" == 1 ]]
   LINE="$NEW_SECRET_LINE" awk \
     '/^PROXY_SHARED_SECRET=/ { print ENVIRON["LINE"]; next } { print }' \
     "$OLD_ENV" >"$ROLLBACK_ENV"
   [[ "$(diff "$OLD_ENV" "$ROLLBACK_ENV" | grep -c '^[<>]')" == 2 ]]

   REMOTE_TEMP="$(ssh "$OLD_HOST" 'sudo mktemp /root/.mud-web-proxy.env.XXXXXX')"
   ssh "$OLD_HOST" "sudo tee '$REMOTE_TEMP' >/dev/null" <"$ROLLBACK_ENV"
   ssh "$OLD_HOST" \
     "sudo install -o root -g mud-web-proxy -m 0640 '$REMOTE_TEMP' /etc/mud-web-proxy.env &&
      sudo rm -f -- '$REMOTE_TEMP'"
   [[ "$(ssh "$OLD_HOST" "sudo sha256sum /etc/mud-web-proxy.env" | awk '{print $1}')" \
     == "$(sha256sum "$ROLLBACK_ENV" | awk '{print $1}')" ]]
   ```

   The `diff` check proves that exactly one line changed. Record the change in
   the private record. If you rotated `ADMIN_TOKEN` or `APNS_TEST_SECRET`,
   operator tools that now hold the new values fail against the old host
   until you carry those lines over the same way.

5. Reconfirm the running Ubuntu kernel passes the check above. If the old
   host is already isolated, restore its original Cloud Firewall using the
   recorded command. Then run the routing-reverse command. On the old host run
   `systemctl enable --now mud-web-proxy`, wait for loopback health, then run
   `systemctl enable --now caddy`. The old host still holds its own valid
   certificate, so there is no TLS gap on the way back.
6. Verify public health, WSS, and a complete MUD session.

## Retention and deletion

The seven-day retention and the five deletion conditions in
[Old-Droplet retention and deletion](new-droplet-cutover.md#old-droplet-retention-and-deletion)
still apply.

- **Isolate it once acceptance passes.** Move the old Droplet to a Cloud
  Firewall that allows only administrative SSH, with no public 80 or 443.
  Leave the Droplet powered on with both units disabled. Rollback step 5
  re-enables them.

At deletion, revoke the old APNS key if you rotated it, along with any other
rotated credential whose old value only the old host still used. Record who did
it and when.
