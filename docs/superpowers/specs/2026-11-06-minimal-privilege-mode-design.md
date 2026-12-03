# Minimal Privilege Mode Design

**Date:** 2026-11-06
**Status:** Awaiting review

## Problem

`snapmanager` is effectively root today, despite what `SECURITY.md` says.
Reading the code shows at least three independent paths:

- `sudo cp` and `sudo chmod` are granted without argument limits, and `/etc` is
  in `ReadWritePaths=`, so a file can be copied into `/etc/sudoers.d/`.
- The app can write a unit to `/etc/systemd/system` and start it as
  `snapcast-radio-*.service`. Generated units have no `User=`, so they run as root.
- The raw radio config editor accepts any `ExecStart=` or `User=`. Its own
  comments treat this as a reliability guard, not an authorization boundary, so
  a web admin is already root.

Separately, and with no compromise needed, `ffmpeg` processes remote streams as
root and generated `snapclient` instances run as root.

`SECURITY.md:107` claims `snapmanager` cannot run arbitrary binaries as root or
write outside the listed paths. That claim is false and must be corrected.

These paths were found by reading code. They have not been exercised on a live
host.

## Goals

- Add an opt-in `minimal` install in which a compromised web app or web admin
  cannot reach root.
- Keep radio and MPD pipes, snapserver and snapclient control, config editing,
  logs, watchdogs and app-owned backups working in `minimal`.
- Let an admin update packages through a command that requires their own `sudo`
  and explains what it will do before doing it.
- Reduce avoidable root exposure in `full`, and document honestly what remains.

## Non-goals

- Making `full` non-root-equivalent. `sudo apt-get` alone allows it through
  hooks such as `APT::Update::Pre-Invoke`, and package install is `full`'s purpose.
- Replacing `sudo` with polkit or restoring `NoNewPrivileges=yes` on
  `snapmanager.service`. Both are possible later; a single helper behind `sudo` is
  enough for the primary goal and adds no new package dependency.
- AirPlay (`shairport-sync`, `nqptp`), `librespot` and `myMPD` in `minimal`.
- Signature verification of release artifacts. The SHA256 check detects
  corruption, not a compromised release, because hash and file share one source.

## Decisions

| Decision | Choice |
|---|---|
| Package changes in `minimal` | Never from the UI; only through the admin's `sudo` |
| Audio sources in `minimal` | Radio and MPD |
| Default | Interactive prompt defaulting to `full`; `-y` means `full` |
| Elevation in `minimal` | One root-owned helper, granted through `sudoers` |
| Existing installs | Stay in their current mode across updates |

## Threat model for `minimal`

**Attacker:** full control of the `snapmanager` process, including anything a
web admin can do.

**Must not be reachable:** root on the host, or code execution as any account
other than `snapmanager`, `snapaudio`, `snapserver`, `snapclient` or `mpd`.

**Accepted:** the attacker controls audio, snapserver config and the app's
database. Snapserver `process` streams run commands as `snapserver`, which is
accepted because that account is unprivileged.

**Enforcement is OS-level.** Capability flags only shape the UI and API. Removing
a flag must never be what stops an attacker: `sudoers`, file ownership and unit
definitions do that.

## Architecture

### Mode selection

`install.sh` gains `--privileges minimal|full`, plus a prompt after the existing
`--mode` prompt. `--mode` (client/server/both) stays a separate axis.

The installed mode lives in a root-owned marker,
`/usr/local/libexec/snapcast-manager/privileges`. The updater and installer trust
only this marker. `SNAPCAST_PRIVILEGES` in `.env` is a copy for the app.

### Filesystem ownership in `minimal`

| Path | Owner |
|---|---|
| `/opt/snapcast-manager` code | `root:root` |
| `/opt/snapcast-manager/data`, `server/snapshots` | `snapmanager` |
| `server/.env` | `root:snapmanager`, `0640` |
| `/usr/local/libexec/snapcast-manager/` | `root:root` |
| `/usr/local/sbin/snapcast-manager-update` | `root:root`, `0755` |
| `/etc/systemd/system/**`, `/etc/sudoers.d/**` | `root:root` |
| `/etc/snapcast-manager/` (includes real snapserver config) | `snapmanager` |
| `/var/lib/snapcast-manager/` (instance env files) | `snapmanager` |
| `/etc/default/snapclient`, `/etc/mpd.conf` | `snapmanager` |
| `/var/backups/snapmanager` | `snapmanager`, `0700` |

`/etc/snapserver.conf` becomes a root-placed symlink into
`/etc/snapcast-manager/`, so the app can use `writeFileAtomic()` without `sudo`.
The same treatment applies to `.base`, `.bak` and `conf.d`.

`ReadWritePaths=` is reduced to exactly the `snapmanager` rows above plus
`/run/snapcast-manager`, and no longer contains `/etc`, `/var`, `/usr` or `/run`.

The root-owned code tree matters because anything `snapmanager` can edit and root
later executes is an escalation path. Today `install.sh:871` gives the tree to
`snapmanager`.

### Privilege helper

`/usr/local/libexec/snapcast-manager/priv` is a small root-owned bash script. The
`minimal` sudoers file, `scripts/sudoers.d/snapcast-manager-minimal`, grants only:

```
snapmanager ALL=(root) NOPASSWD: /usr/local/libexec/snapcast-manager/priv *
```

A helper is used instead of `sudoers` wildcards because `*` in `sudoers` also
matches spaces. `systemctl stop snapcast-radio@*.service` would match
`snapcast-radio@a.service ssh.service`. The existing grant has this weakness.

| Subcommand | Validation |
|---|---|
| `unit <action> <unit>` | Action in start/stop/restart/enable/disable; unit is an exact fixed name or fully matches a template pattern |
| `alsactl-store` | No arguments |
| `kill-conn <ip> <port>` | Strict IP and port validation, then a fixed `ss -K` call |

Allowed units: `snapserver.service`, `snapclient.service`, `mpd.service`,
`mpd.socket`, `snapcast-radio@<id>.service`, `snapclient-manager@<id>.service`.

The helper sets its own `PATH`, uses absolute binary paths, takes exactly the
expected argument count, and fails closed. `<id>` must match the strict character
set of generated instance IDs, confirmed against the real slug and ID code during
planning.

Logs need no helper: `snapmanager` joins `systemd-journal`.

### Service sandbox drop-ins

`minimal` must assume every config file `snapmanager` can write is attacker
controlled. That creates a trap for MPD: `mpd.conf` chooses `user` and can define
a `pipe` output that runs commands. If `mpd.service` starts as root, writing
`mpd.conf` is root code execution.

The installer therefore places root-owned drop-ins that set the account at the
unit level:

```
# /etc/systemd/system/mpd.service.d/snapcast-minimal.conf
[Service]
User=mpd
Group=audio
NoNewPrivileges=yes
CapabilityBoundingSet=
```

`snapserver.service` and `snapclient.service` get equivalent drop-ins, because
`/etc/default/snapclient` is `snapmanager`-writable and may be loaded as an
environment file. Install fails if a unit's effective `User=` is empty or `root`
after the drop-ins apply.

The app's generated config must drop the `user` setting from `mpd.conf`, because
a process started as `mpd` cannot switch to another account and MPD may fail on
it. Effective unit contents must be checked against real Debian packages during
implementation.

### Template units in `minimal`

Two units are installed once as root and never written by the app:

- `snapcast-radio@.service`
- `snapclient-manager@.service`

Both set `User=snapaudio`, `Group=audio`, `NoNewPrivileges=yes`,
`ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, and read only
`/var/lib/snapcast-manager/<kind>/%i.env`.

That env file is attacker controlled, so:

- The unit account is never root. This is what makes the env file safe.
- `UnsetEnvironment=` removes `LD_PRELOAD` and `LD_LIBRARY_PATH`.
- `ExecStart` calls a fixed root-owned script,
  `/usr/local/libexec/snapcast-manager/radio-run`, which passes the URL as one
  quoted argument. The FIFO path derives from `%i`, never from the env file.

`daemon-reload` is not needed because no unit files change.

### Server changes

`platform/capabilities.ts` derives capabilities from `SNAPCAST_PRIVILEGES`.
`GET /api/status` returns them. `requireCapability()` middleware returns `403`
with `code: "CAPABILITY_DISABLED"`.

| Capability | `full` | `minimal` |
|---|---|---|
| Package install, update, uninstall, Node update, `snap-ctrl` install | Yes | No |
| Crontab, script editor | Yes | No |
| Raw radio unit editor, pipe adoption | Yes | No |
| Restore outside app-owned paths | Yes | No |
| AirPlay, myMPD, librespot control | Yes | No |
| Radio and MPD pipes, `mpd.conf` editor | Yes | Yes |
| Snapserver and snapclient config and control | Yes | Yes |
| Logs, watchdogs, app-owned backups, update checks | Yes | Yes |

A `UnitBackend` interface (`install`, `remove`, `unitName`) has two
implementations:

- `GeneratedUnitBackend` keeps today's per-instance files for `full`.
- `TemplateUnitBackend` writes only env files for `minimal`.

`pipeSources.ts` and `snapclientInstances.ts` call the interface instead of
building and installing units directly. `platform/systemd.ts` routes `control()`
through `priv unit` in `minimal`. `watchdog.ts` and the `alsactl` call route
through the helper.

`backup.ts` and `config.ts` skip `sudo` in `minimal`, because those paths are
app-owned. In-app backups cover app-owned paths only; `/var/lib/snapserver` is
backed up by the updater, which runs as root.

### Client changes

`AppSidebar.vue`, `Setup.vue` and the package views read capabilities. Disabled
features are hidden, and where a user would expect an action, the UI shows
"Update available" with the fixed command. All strings go in the `en` and `es`
locale files.

## Updating in `minimal`

```
sudo snapcast-manager-update [all|manager|snapserver|snapclient|mpd]
```

1. Read the root-owned marker and the current versions.
2. Show a plan: each package, current and target version, source URL, SHA256,
   services to restart, and backup path.
3. Ask for confirmation. `--yes` skips it only when passed explicitly.
4. Download, verify size and SHA256 with `scripts/lib/verify-download.sh`, back
   up, install, restart, and run a health check.
5. On failure, stop and report the backup path.

**Rules that keep this from becoming an escalation path:**

- `sudo` is the admin's own, with their password. No `NOPASSWD`, and the app never
  invokes it.
- The updater never executes or sources a file `snapmanager` can write.
- It never follows symlinks in `snapmanager`-writable paths: no recursive
  dereferencing `chown`, and no `tar` that follows links.
- `npm` builds run as an unprivileged account in a temporary directory. Root only
  copies the result; it never runs `npm` or the app's code. Today `npm install` at
  `install.sh:717` runs as whichever user ran the installer.
- The UI shows one constant command, also published in the docs, because a
  compromised UI could display a different one.

The updater replaces itself only from a verified release.

## Hardening `full`

- `SECURITY.md` states plainly that `full` is root-equivalent, and points to
  `minimal` for isolation.
- Generated radio and snapclient units gain `User=snapaudio` and `Group=audio`.
- Radio `ExecStartPre` keeps root with systemd's `+` prefix, because it may need
  to recreate `/run/snapcast-manager` before `snapmanager.service` starts. Its
  content is generated, never user-supplied, and `ffmpeg` runs as `snapaudio`.
- The raw editor protects `ExecStart*`, `ExecStop*`, `ExecReload`, `ExecCondition`,
  `User`, `Group`, `DynamicUser`, `SupplementaryGroups`, `Environment*`, `PAMName`
  and `AmbientCapabilities`: they must match the current on-disk unit, or the
  generated unit when none exists. Comparing against the on-disk unit keeps
  existing custom units editable without letting the editor change who or what
  runs. Other directives stay free, and this remains reliability hardening rather
  than a boundary.
- `installPrivilegedFile()` and other direct file operations move to helper
  subcommands with a fixed destination allowlist, then `cp`, `chmod`, `chown`,
  `rm`, `mv` and `mkdir` leave `sudoers`.
- `tar` and `make` leave `sudoers` only if backups and the AirPlay build no longer
  need root; otherwise they stay and remain disclosed.
- `sudo chgrp` in `ensureRuntimeDir()` has no matching grant and fails silently.
  `RuntimeDirectory=` already covers it, so the call is removed.

## Migration

- **Updating an existing install:** the mode does not change. Generated units are
  regenerated with `User=snapaudio`.
- **Custom radio units:** migration detects any unit whose `ExecStart` differs
  from the generated form, leaves it unchanged, and warns. It must not silently
  change behavior or delete edits.
- **`install.sh --privileges minimal` on an existing `full` install:**
  1. List what stops working, and which custom units or scripts block the change.
  2. Require confirmation.
  3. Convert instances to templates, re-own files, swap `sudoers`, and restart.
  4. If the service fails to start, restore the previous state, as the existing
     user migration does.
- **Back to `full`:** the same flow in reverse.

## Testing

**Unit tests:** capabilities, `requireCapability()`, both `UnitBackend`
implementations, the directive denylist, and `systemd.ts` routing per mode.

**Helper tests:** `scripts/test-priv-helper.sh`, following the existing
`scripts/test-*.sh` pattern. Cases include `ssh.service`, two units in one
argument, `--` flags, path traversal, shell metacharacters, and wrong argument
counts.

**Container integration:** run `scripts/test-container-integration.sh` for both
modes. In `minimal`, the negative checks matter most:

- `sudo -l -U snapmanager` lists only the helper.
- `sudo -n cp`, `apt-get`, `tar` and `make` fail as `snapmanager`.
- `snapmanager` cannot write `/etc/systemd/system`, `/etc/sudoers.d`, the code
  tree, the updater, or the helper.
- A radio unit's `ffmpeg` and a snapclient instance run as `snapaudio`.
- `mpd.conf` with `user "root"` and a `pipe` output does not run anything as root.
- A malicious env file cannot change the FIFO path or run as root.
- Disabled routes return `403`.

**Real hardware:** the audio and package paths remain outside CI, so the
`SECURITY.md` real-hardware checklist gains a `minimal` section.

## Delivery order

Each phase ships on its own:

1. **Honest baseline:** `SECURITY.md`, `User=` on generated units, editor denylist,
   `chgrp` removal, migration of existing units.
2. **Foundation:** capabilities, `priv` helper, `UnitBackend`, sandbox drop-ins.
3. **`minimal` install:** installer prompt and flag, ownership model, templates,
   client changes, integration tests.
4. **Updater:** `snapcast-manager-update`, UI command, documentation.
5. **`full` narrowing:** move file operations to the helper and trim `sudoers`.
   Lowest priority, because `apt-get` keeps `full` root-equivalent regardless.

Phase 3 should not be released before phase 4, or `minimal` installs have no
supported update path.

## Open questions for implementation

- Do Debian's `mpd.socket`, runtime directory and `/var/lib/mpd` ownership work
  with `User=mpd` set at the unit level?
- Does `snapserver`'s package accept `/etc/snapserver.conf` as a symlink across
  upgrades, given that it is a dpkg conffile?
- Does snapclient work under `snapaudio` with only `audio` group access on real
  hardware, particularly with PipeWire or PulseAudio hosts?
- Should `/var/lib/snapserver` state be visible to in-app backups through group
  access, or remain updater-only as designed?
