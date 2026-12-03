# Physical output paths for snapclient instances — Design Spec

**Date:** 2026-12-02
**Status:** Approved (design), awaiting spec review
**Branch:** `feat/physical-output-paths` (from `main` at v0.4.5)

## Goal

Each snapclient instance must keep playing through the same physical port
after a reboot, even when Linux numbers the ALSA cards differently or names
identical DACs `A`, `A_1`, `A_2` in another order.

Target setup: a Dell Wyse 5070 running Proxmox, with Snapcast Manager and
snapclient on the host itself, eight zones: seven identical Apple USB-C DACs
plus the built-in jack.

## What exists today

- `server/src/services/snapclientInstances.ts` lists outputs from `aplay -l`
  plus `/proc/asound/{cards,pcm}` and stores the chosen one as
  `hw:CARD=<id>,DEV=<n>` in `snapclient_instances.soundcard`.
- `buildEnvContent()` writes `SNAPCLIENT_OPTS="-h … -p … -s <soundcard>
  --hostID <hostId|id> --instance <n>"` to `/etc/snapclient-manager/<id>.env`.
- `buildServiceContent()` writes a unit with
  `ExecStart=/usr/bin/snapclient $SNAPCLIENT_OPTS`, `Restart=on-failure`,
  `RestartSec=5`.
- The output is fixed when the instance is saved. Nothing resolves it when
  the unit starts, and at boot systemd starts the units without Node.
- ALSA card IDs come from the driver. Identical USB DACs get `A`, `A_1`,
  `A_2` in detection order, which can change between boots, so a zone can
  silently move to another DAC.

## Decisions

1. **Resolve inside the unit.** Only a process that runs on every unit start
   (boot, manual start, systemd's automatic restart) can resolve the port at
   the right moment. Rejected: Node rewriting the env file before each start
   (misses boot and automatic restarts), and udev rules that pin card IDs
   (writes to `/etc/udev`, depends on rename timing, and does not show which
   PCM was really used).
2. **One resolver.** `server/scripts/snapclient-launch.sh` resolves the port
   both when launching snapclient and when Node asks for the tone test
   (`--resolve`), so the tone plays exactly where snapclient would.
3. **Existing instances are not migrated.** A name like `A_1` may already
   point at a different DAC than the one the user set up, so only the user
   can confirm which port a zone belongs to.
4. **Never fall back.** A missing or invalid port never starts snapclient
   on `default` or on another card.

## Data model

Migration adds two nullable columns to `snapclient_instances`:

| Column        | Type    | Meaning                                                  |
|---------------|---------|----------------------------------------------------------|
| `output_path` | TEXT    | Link name under `/dev/snd/by-path/`, e.g. `pci-0000:00:14.0-usb-0:1.2:1.0` |
| `output_dev`  | INTEGER | PCM device number (`DEV`)                                |

Both set: the instance uses a physical port. Both null: a legacy instance
that uses `soundcard` exactly as today.

`soundcard` is `NOT NULL`, so physical-port rows store the current
`hw:N,D` at save time there. It is informational only and never used to
launch them.

New instances are always created with a physical port. Legacy rows can
switch to a physical port; there is no switch back to a name.

`host_id` and `instance_num` are never changed by switching outputs, so
Snapserver keeps seeing the same client.

## Unit and env file

**Legacy instance:** env file and unit are byte-for-byte what they are today.

**Physical-port instance:**

```
# env
SNAPCLIENT_OPTS="-h <host> -p <port> --hostID <hostId|id> --instance <n>"
SNAPCLIENT_OUTPUT_PATH="<by-path link name>"
SNAPCLIENT_OUTPUT_DEV="<n>"
```

```
[Service]
Type=simple
EnvironmentFile=/etc/snapclient-manager/<id>.env
RuntimeDirectory=snapclient-manager/<id>
RuntimeDirectoryPreserve=yes
ExecStart=/opt/snapcast-manager/server/scripts/snapclient-launch.sh
Restart=on-failure
RestartSec=5
SuccessExitStatus=143
RestartPreventExitStatus=2 3
```

`SuccessExitStatus=143` makes a manual stop (the launcher exits 143 on
SIGTERM) end as inactive, not failed. `RestartPreventExitStatus=2 3` stops
retrying a configuration that cannot heal (invalid input, link not a
control device). The launcher maps snapclient's own exit codes 2, 3 and
143 to 1 so they still restart.

The launcher path comes from the running server's own location (as
`installShairportSync()` already does), not a hard-coded `/opt`.

## Launcher: `server/scripts/snapclient-launch.sh`

POSIX `sh` (Debian runs it with dash). It ships in the install tree, which `install.sh` chowns to the snapmanager user like the other server scripts; the generated systemd units run it as `snapaudio` (group `audio`), which can read `/dev/snd/by-path` and `/proc/asound` and open `hw:N,D`.

**Inputs:** `SNAPCLIENT_OUTPUT_PATH`, `SNAPCLIENT_OUTPUT_DEV`,
`SNAPCLIENT_OPTS`. For tests only: `SNAPCLIENT_LAUNCH_ROOT` (prefix for
`/dev/snd` and `/proc/asound`), `SNAPCLIENT_BIN` (default
`/usr/bin/snapclient`), `SNAPCLIENT_LAUNCH_WAIT` (default 30 s),
`SNAPCLIENT_LAUNCH_POLL` (default 2 s), `STATE_DIRECTORY`/`RUNTIME_DIRECTORY`
from systemd for the state file.

**Resolve:**

1. Validate inputs: the path is a plain name (no `/`, no `..`), DEV is a
   non-negative integer. Otherwise exit 2, `status=invalid`.
2. Find the link: `/dev/snd/by-path/<path>`; if missing, try the sibling
   name with `-usb-` and `-usbv2-` swapped (same physical port, two names
   udev creates). Wait for one to appear, checking every second, up to the
   wait limit.
3. The link target must be `controlC<N>`. Otherwise exit 3, `status=invalid`.
4. `/proc/asound/card<N>/pcm<DEV>p/info` must exist and contain
   `stream: PLAYBACK`. Otherwise exit 4, `status=not-playback`.
5. The PCM is `hw:<N>,<DEV>`.

Missing after the wait: exit 5, `status=missing`. systemd restarts the unit
after 5 s and the wait starts again, so a DAC that shows up late is picked
up without user action.

**`--resolve` mode:** print `hw:<N>,<DEV>` and exit 0, or print the reason
on stderr with the same exit codes. Wait limit is 0 in this mode (the tone
test must answer immediately).

**Launch mode:**

1. Resolve, write state `status=running pcm=hw:N,D card=N path=… at=<ISO>`.
2. Start `snapclient $SNAPCLIENT_OPTS -s hw:N,D` as a child, forward
   SIGTERM/SIGINT to it.
3. Every poll interval, check the link still points at `controlC<N>`. If it
   is gone or points elsewhere, kill snapclient, write `status=lost`, exit 6.
   Without this, a DAC unplugged while playing frees index N, another DAC
   can take it, and snapclient would reopen `hw:N,D` on the wrong DAC.
4. When snapclient exits on its own, exit with its code.

**State file:** `$RUNTIME_DIRECTORY/state` (i.e.
`/run/snapclient-manager/<id>/state`), `key=value` lines, written to a temp
file then renamed. `RuntimeDirectoryPreserve=yes` keeps it after a failure so
the panel can show why. World-readable (the default mode 0755 directory).

Works the same whether the unit runs as root (main today) or as `snapaudio`
(minimal-privilege phase 1, merged later): systemd creates the runtime
directory owned by the unit's user.

## Server

**Listing (`listPhysicalOutputs()`):** read `/dev/snd/by-path/`, resolve
each link to `controlC<N>`, drop the `usbv2` twin when its `usb` sibling
points at the same card, read the card name from `/proc/asound/cards` and
each `pcm<D>p/info` (playback only, name from `name:`). Returns
`{ path, port, cardNumber, cardName, device, deviceName, pcm, inUseBy }`
where `port` is a short label (`USB 1.2`, `PCI 00:1f.3`) and `pcm` is the
current `hw:N,D`. `inUseBy` names the instance using that output: a
physical-port row with the same path (or its twin) and DEV, or a legacy row
whose `CARD=<id>` resolves to that card number right now. Takes a root prefix so tests run against a fake tree.
HDMI/SPDIF/DisplayPort are filtered like today.

**Instance view:** each instance gains `outputPath`, `outputDev`, and
`lastStart` (parsed state file: status, pcm, path, at) or `null`.

`mixerCard` (the card for the ALSA mixer endpoints) is the card ID for
legacy rows and the port's current card number for physical rows, or null
when the DAC is missing.

**Create/update:** the UI always creates instances with `outputPath` +
`outputDev` and `confirmedTone: true`. The API still accepts a legacy
`soundcard` on create so existing scripts keep working. Update of a legacy
row may keep its `soundcard` (name, host, port and host ID edits keep
working) or switch to `outputPath` + `outputDev`. A new or changed
`outputPath` must currently exist in the listing, must not be used by
another instance, and requires `confirmedTone: true` in the body (the user
ticked "I heard the tone"); otherwise the request is rejected with 400.
Update keeps `host_id` and `instance_num`, rewrites unit + env,
`daemon-reload`, and restarts the unit (even if it was stopped).

**Tone (`POST /snapclient-instances/:id/tone`, `POST
/snapclient-instances/outputs/tone` with `{ outputPath, outputDev }`):**

- Resolve the PCM: physical port via `snapclient-launch.sh --resolve`,
  legacy via its stored `soundcard`. The candidate route only accepts a
  path present in the listing right now.
- Generate 1 s of 700 Hz sine, stereo S16_LE at 48 kHz, −24 dBFS peak, 20 ms
  linear fade in and out, in Node.
- Play with `aplay -q -D <pcm> -f S16_LE -r 48000 -c 2 -` (no sudo:
  `snapmanager` is in group `audio`), stdin = the samples, 10 s timeout.
  `RunOptions.input` is extended to accept a `Buffer`.
- Response: `{ pcm }` on success. On failure, `{ error, pcm }` with
  `aplay`'s message; "Device or resource busy" gets the hint to stop the
  instance first. A missing port names the port.

## Client (`ClientDashboard.vue`)

- **Instance card:** the saved output, either the physical port (short label
  plus full path) or the legacy name with a "by name (may change after a
  reboot)" badge; and the last start: `hw:2,0 · 14:32`, "Missing DAC on USB
  1-1.2 (waiting)", "PCM 0 is not a playback device", or nothing if the
  instance never started with a physical port.
- **Create/edit modal:** the output list comes from the physical listing.
  Each option shows card name, port label and full path, and `hw:N,D now`;
  options used by another instance are disabled with its name. A **Test
  tone** button plays on the selected option. Saving a physical port
  requires ticking "I heard the tone in <zone>".
- **Legacy instance:** a **Switch to physical port** action opens the same
  flow on that instance. Nothing switches on its own.
- **Tone action** on each instance card for its current output.
- New strings in `en` and `es`.

## Packaging

`release.yml` copies `server/scripts/` files one by one; add
`snapclient-launch.sh` there with `chmod +x`. Without it a release would
ship units pointing at a missing file (the same class of bug as the earlier
missing `sudoers.d`).

## Testing

**Server (vitest, CI):**
- `listPhysicalOutputs()` on a fake tree: identical DACs, `usb`/`usbv2`
  twins shown once, capture-only PCM excluded, HDMI excluded, built-in
  `pci-…` jack listed, `inUseBy` set.
- Env and unit for a legacy instance are identical to today's output.
- Env and unit for a physical-port instance contain the launcher and the
  two variables, and keep `--hostID`/`--instance`.
- Switching a legacy instance keeps `host_id` and `instance_num`; it is
  rejected without `confirmedTone`; a path not in the listing is rejected.
- Tone samples: length, peak level, 700 Hz, fades.
- Tone route: busy error surfaced with the hint; missing port named.
- **Launcher** (vitest spawning `sh snapclient-launch.sh` against a temp
  fake root, with a fake snapclient that records its arguments):
  - same path resolves to `hw:0,0`, then to `hw:2,0` after the link moves
    from `controlC0` to `controlC2`;
  - missing DAC: exit 5, fake snapclient never runs, state `status=missing`;
  - DAC appears during the wait: launches;
  - capture-only PCM: exit 4;
  - only the `usbv2` twin exists: resolves;
  - invalid path (`../x`): exit 2;
  - link moves while running: snapclient killed, exit 6, `status=lost`.

**Client (vitest):** the modal requires the tone confirmation before saving
a physical port; legacy badge and last-start text render.

## Documentation

`docs/snapclient-outputs.md`: how outputs are chosen, what the badges and
last-start messages mean, how to switch a legacy instance, and the Wyse
validation: each zone alone (tone, then real audio), all eight together,
reboot and repeat, plug the DACs in a different order and repeat, unplug one
DAC (its zone shows missing, the others keep playing), plug it back (its zone
recovers on its own).

## Out of scope

- Migrating legacy instances automatically.
- Hot-plug start (a missing DAC is retried by systemd every 5 s plus the 30 s
  wait; no udev trigger).
- Switching the minimal-privilege branch's migration: done when that branch
  is rebased on this work (its "generated unit" check compares `ExecStart`,
  which now has two generated forms).
