# Snapclient outputs

Each snapclient instance plays through one ALSA output. Snapcast Manager
can bind an instance to a **physical port** so it keeps its DAC after a
reboot, even with several identical USB DACs.

See [Room calibration](room-calibration.md) to measure several outputs in
one room, including subwoofers managed by a second Snapcast Manager.

## Why names are not enough

Linux names sound cards in the order it detects them. Identical USB DACs
get `A`, `A_1`, `A_2`, … and card numbers `1`, `2`, `3`, … in that order,
which can change between boots. An instance saved as `hw:CARD=A_1,DEV=0`
can end up on a different DAC without any error.

A port under `/dev/snd/by-path/` (for example
`pci-0000:00:14.0-usb-0:1.2:1.0`) names the physical USB port, so it does
not change.

## How it works

- The output list shows, for each port: the card name, a short port label
  (`USB 1.2`, `PCI 00:1f.3`), the full path, and the PCM it maps to right
  now (`hw:2,0 now`). HDMI and S/PDIF outputs are not listed.
- A port can only be saved after you play the **test tone** on it and tick
  "I heard the tone in <zone>".
- On every start of the instance (boot, manual start, automatic restart),
  `server/scripts/snapclient-launch.sh` resolves the port to `hw:N,D`,
  checks it is a playback device and starts snapclient with `-s hw:N,D`.
- If the DAC is missing, the instance does **not** start on any other
  output. It waits 30 s, then systemd retries every 5 s, so it starts by
  itself once the DAC appears.
- If the DAC disappears while playing, snapclient is stopped and the port
  is resolved again on the next start. This stops it from playing on
  another DAC that took the same card number.
- The instance card shows the saved port and its **last start**: the PCM
  used (`hw:2,0 · 14:32`), or why it is not playing ("Missing DAC on USB
  1.2 (waiting)").

## Existing instances

Instances created before this feature keep working exactly as before, by
name, and show the badge "By name (may change after a reboot)". They are
not switched automatically, because the name may already point at a
different DAC than the one you set up.

To switch one: **Edit** → **Switch to physical port** → choose the port →
**Test tone** → tick the confirmation → **Save changes**. The instance
keeps its host ID and instance number, so Snapserver still sees the same
client (same group, same volume).

## Test tone

**Test tone** plays a 1 s, 700 Hz tone at a low level on the exact output
the instance would use. While the instance is playing, its DAC is busy and
the tone fails with "Device or resource busy"; stop the instance first.

The tone uses `aplay` from `alsa-utils`. If it says "aplay not found",
install `alsa-utils` (`install.sh` and installing or updating snapclient
from the panel both do this).

## Output mode

Each instance has an **Output mode**, chosen when you create or edit it:

- **Stereo** (default): left and right as they are.
- **Mono**: L+R on both channels. Use it when the cable carries only one
  channel, for example 3.5 mm to a mono 1/4" plug (one ring) into an
  amplifier input. With stereo, whatever is only on the right channel is
  lost.
- **Balanced**: L+R on the left and the same signal inverted on the right.
  Use it only with a TRS (two rings) or XLR cable into a balanced input:
  the input takes the difference of the two, so it gets the full mix at
  twice the level and rejects noise picked up by the cable. With other
  cables it can sound thin, and into an input that adds L and R it is
  silent.

The test tone plays in the chosen mode. Mono and balanced use ALSA PCMs
that Snapcast Manager writes to
`/etc/alsa/conf.d/60-snapcast-manager.conf` (`snapmgr_mono` and
`snapmgr_balanced`, opened as `snapmgr_<mode>:CARD=<n>,DEV=<d>`). The
launcher still resolves the physical port on every start; the "Last start"
line and Output diagnostics keep showing `hw:N,D`.

To check a balanced or mono output by hand on the host:

```bash
speaker-test -D snapmgr_balanced:CARD=2,DEV=0 -c 2 -t sine -l 1
```

## The tone or the music is silent

If the tone and the music only make a faint click, an ALSA control of the
card is muted or at 0 %. Open **ALSA mixer** in the client menu (or **Open
mixer** on the instance) and check the card's switches and volumes, for
example `Master` and `Headphone` on an HDA card. Changes apply at once and
are saved with `alsactl store` for the next boot.

## A USB DAC is connected but not listed

The list only shows DACs that have an ALSA card. Compare `lsusb` with
`cat /proc/asound/cards`. The panel shows a notice under the list for
these two cases:

- **Nothing plugged into the jack.** Apple's USB-C to 3.5 mm adapter
  (`05ac:110a`) only exposes its audio interfaces while a plug is in the
  jack. Without one it is a HID device and has no card. Keep its cable
  connected; if it comes out, the zone shows the DAC as missing until the
  cable is back.
- **`snd-usb-audio` is not loaded.** Some hosts (Proxmox) do not load it on
  their own. `install.sh` loads it and adds
  `/etc/modules-load.d/snapcast-manager.conf` so it loads at every boot. By
  hand: `modprobe snd-usb-audio`.

## Validating a multi-zone host (example: Dell Wyse 5070, 8 zones)

Seven identical USB DACs and the built-in jack, Snapcast Manager and
snapclient on the host.

The dashboard does not refresh by itself: reload the page to see new
state. **Refresh** in Output diagnostics reloads only that section, not
the instance cards. While the launcher
waits (up to 30 s) for a missing DAC the unit is `active`, so the badge
reads **Running**. Judge by the "Last start" line or the Output
diagnostics, not by the badge.

### 1. Each zone alone

For each zone, one at a time:

1. Stop all instances.
2. Edit the zone, choose its port, **Test tone**, confirm you heard it in
   the right room, save. Saving restarts the instance even if it was
   stopped, so this zone is now running; the others stay stopped.
3. Play real audio to this zone's Snapserver group.
4. Check the card shows `Last start: hw:N,D` and you hear it only in that
   room.
5. Note the port label (`USB 1.2`, …) next to the zone name. Label the
   cables or ports.

### 2. All zones together

1. Start all eight instances.
2. Play different audio (or the same stream with different volumes) to
   each group and walk the rooms.
3. On the host, check that every instance has a different PCM:

   ```bash
   cat /run/snapclient-manager/*/state | grep pcm=
   ```

### 3. After a reboot

1. Reboot the host.
2. Reload the page and check each instance's "Last start" line (or press
   **Refresh** in Output diagnostics); the **Running** badge alone is not
   enough, because it also shows while an instance waits for its DAC. An
   instance whose DAC appears late waits for it (up to 30 s) and then
   starts normally. Only a
   DAC still absent after 30 s shows "Missing DAC on <port> (waiting)";
   systemd then retries every 5 s plus the 30 s wait, so it starts by
   itself once the DAC shows up.
3. Repeat the room walk from step 2. The PCM numbers may differ from
   before the reboot; the rooms must not.

### 4. Different plug order

1. Shut the host down, unplug all USB DACs.
2. Plug them back **into the same ports but in a different order**, boot.
3. Repeat the room walk. Each zone must still play in its own room.

### 5. A missing DAC

1. Unplug one DAC while everything plays.
2. Within about 2 s its zone stops and shows "DAC on <port> disappeared;
   restarting"; the other seven keep playing. About 35 s later (5 s
   restart delay plus the 30 s wait for the DAC) it shows "Missing DAC on
   <port> (waiting)" and keeps retrying.
3. Plug it back into the same port. Its zone starts again by itself.

## Output diagnostics

The **Output diagnostics** section on the client dashboard is read-only.
For each zone it shows the saved output, the ALSA PCM it resolves to now,
the PID of its snapclient, the process that has that PCM open, and the
format and rate in use.

- **Not playing** while snapclient runs and the PCM is free is normal:
  snapclient closes the device when nothing plays.
- **… is also the output of: …** — two zones resolve to the same PCM.
  One of them is on the wrong port; fix it with **Switch to physical port**
  or by choosing another port.
- **Held by another process** — something else (PipeWire, PulseAudio,
  `aplay`, …) has the zone's DAC open. Stop it or exclude that card from it.
- **Held by the snapclient of …** — another zone plays on this DAC.
- **Same host ID … and instance …** — two zones register as the same
  Snapserver client, so the server mixes up their groups and volumes. Give
  one of them another host ID.

Hardware mixer levels saved by `alsactl store` follow card detection
order, so after a reboot identical DACs may swap their hardware levels.
Keep identical DACs at the same hardware level and adjust volume in
Snapcast.

Use **Test tone** on each row to check which room the zone plays in. While
the zone itself plays, its DAC is busy and the tone reports it.

Useful commands on the host:

```bash
ls -l /dev/snd/by-path/
cat /proc/asound/cards
journalctl -u 'snapclient-manager-*' -n 50 --no-pager
```
