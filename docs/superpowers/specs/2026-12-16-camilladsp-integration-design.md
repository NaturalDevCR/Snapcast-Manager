# CamillaDSP Integration — Design Spec

**Date:** 2026-12-16
**Status:** Approved (user delegated all decisions: "do it autonomously, all phases")
**Branch:** `feat/camilladsp-dsp` (based on `feat/minimal-privilege-phase-1`, needs its `snapaudio` account)

## Goal

Give every managed snapclient instance an optional DSP stage powered by
[CamillaDSP](https://github.com/HEnquist/camilladsp), installed, configured and
controlled entirely from Snapcast Manager: parametric EQ, channel mode (stereo,
mono, left, right, swap), crossover, per-channel trim/delay/polarity, limiter,
live volume, level meters, presets and REW filter import. A user who never
touches the DSP switch sees no change.

## Decisions

| Question | Decision |
|---|---|
| Audio path | snapclient → ALSA Loopback (`snd-aloop`) → CamillaDSP → real card |
| Process model | One CamillaDSP process and systemd unit per DSP-enabled instance |
| CamillaDSP version | Major 4 (latest is v4.1.3). Installer only picks v4.x releases |
| Where DSP logic lives | Server only. `shared/` stays type-only (server cannot import runtime code from it), so config generation, frequency-response math and the REW parser are server modules; the client asks the API for curves |
| Config format on disk | JSON written to a `.yml` file. JSON is valid YAML, so no YAML dependency |
| Live control | CamillaDSP WebSocket API on `127.0.0.1`, one port per instance |
| Delivery | All three phases in one branch, one plan |

## Architecture

```
snapclient -s hw:CARD=Loopback,DEV=1,SUBDEV=N --sampleformat R:32:* --latency L
      │
      ▼  (snd-aloop substream N: DEV=1 playback ↔ DEV=0 capture)
camilladsp -p 18740+N -a 127.0.0.1 -s <statefile> /etc/snapclient-manager/dsp/<id>.yml
      │   capture hw:CARD=Loopback,DEV=0,SUBDEV=N  (S32_LE, 2 ch, rate R)
      ▼   playback <instance.soundcard>            (format auto)
real sound card
```

- `instance.soundcard` keeps meaning "the physical output". With DSP off the
  snapclient plays to it directly (today's behaviour). With DSP on, the
  snapclient env file points `-s` at the loopback and CamillaDSP plays to the
  card.
- `snd-aloop` gives 8 substreams per card (`pcm_substreams=8`). Each
  DSP-enabled instance gets the lowest free substream `N` (0–7), stored in the
  database. That caps DSP at **8 instances per host**; the API refuses a 9th
  with a clear message.
- The WebSocket port is derived, not stored: `18740 + N`.
- Capture format is fixed to `S32_LE`, 2 channels, at the configured sample
  rate. Whoever opens a loopback substream first fixes its format, so the
  snapclient is forced to match with `--sampleformat <rate>:32:*`.

### Names and files

| Thing | Value |
|---|---|
| DSP unit | `snapclient-manager-<id>-dsp.service` |
| DSP config | `/etc/snapclient-manager/dsp/<id>.yml` (0644) |
| Statefile | `/var/lib/snapcast-dsp/<id>.yml` (systemd `StateDirectory=snapcast-dsp`) |
| Binary | `/usr/local/bin/camilladsp` |
| Module load | `/etc/modules-load.d/snapcast-manager-aloop.conf` → `snd-aloop` |
| Module options | `/etc/modprobe.d/snapcast-manager-aloop.conf` → `options snd-aloop pcm_substreams=8` (only written when no other file under `/etc/modprobe.d` already sets `snd-aloop` options) |

The unit name matches the existing sudoers glob
`snapclient-manager-*.service`, and both the config directory and the unit glob
are already part of `services/backup.ts`'s snapclient sources, so DSP state is
backed up and controllable with no new sudoers systemctl rule.

### DSP unit

```ini
[Unit]
Description=CamillaDSP - <name>
After=sound.target
Before=snapclient-manager-<id>.service

[Service]
Type=simple
User=snapaudio
Group=audio
StateDirectory=snapcast-dsp
ExecStart=/usr/local/bin/camilladsp -p <port> -a 127.0.0.1 -s /var/lib/snapcast-dsp/<id>.yml -l warn /etc/snapclient-manager/dsp/<id>.yml
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
```

The sandbox matters because the WebSocket API has no authentication: any local
process can send it commands, including ones that read or write files
(`SetConfigFilePath`, `File`/`Stdout` devices). Running as `snapaudio` under
`ProtectSystem=strict` with only its state directory writable keeps that to
"can change this zone's audio", which any local user in the `audio` group can
already do.

## Data model

Migration 8 adds two tables:

```sql
CREATE TABLE dsp_settings (
  instance_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  subdevice INTEGER UNIQUE,          -- NULL while disabled
  settings TEXT NOT NULL,            -- JSON DspSettings
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE dsp_presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  settings TEXT NOT NULL,            -- JSON DspPresetSettings
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

Rows are deleted by the service when the instance is deleted (the app does not
enable SQLite foreign keys).

`DspSettings` (types in `shared/dsp.ts`, validated by Zod on the server):

```ts
type EqBandType = 'peaking' | 'lowshelf' | 'highshelf' | 'lowpass' | 'highpass' | 'notch';
interface EqBand { id: string; enabled: boolean; type: EqBandType; freq: number; gain: number; q: number; }
interface CrossoverSide { enabled: boolean; freq: number; order: 2 | 4 | 8; }
interface ChannelSettings { trimDb: number; delayMs: number; invert: boolean; mute: boolean; }
interface DspSettings {
  channelMode: 'stereo' | 'mono' | 'left' | 'right' | 'swap';
  preampMode: 'auto' | 'manual';
  preampDb: number;                  // used when manual
  eq: EqBand[];                      // ≤ 20 bands, applied to both channels
  crossover: { highpass: CrossoverSide; lowpass: CrossoverSide };
  channels: [ChannelSettings, ChannelSettings]; // L, R
  limiter: { enabled: boolean; clipLimitDb: number; softClip: boolean };
  samplerate: 44100 | 48000 | 96000;
  chunksize: 512 | 1024 | 2048;      // latency profile: low / balanced / safe
  latencyOffsetMs: number;           // manual fine-tune, −100…500
}
```

Ranges: freq 10–24000 Hz (and below Nyquist), gain −24…+24 dB, q 0.1–20,
trim −40…+12 dB, delay 0–500 ms, preamp −40…+12 dB, clip limit −20…0 dB.
Defaults: stereo, auto preamp, no bands, crossovers off, channels neutral,
limiter on at −0.5 dB hard clip, 48000 Hz, chunksize 1024, offset 0.

Presets store everything except `samplerate`, `chunksize` and
`latencyOffsetMs` (those belong to the zone's hardware, not the sound).

## CamillaDSP config generation (`server/src/dsp/config.ts`, pure)

`buildCamillaConfig(settings, { subdevice, playbackDevice, name })` returns the
config object. Pipeline order:

1. **Mixer** `channel_mode` (omitted for `stereo`): mono = both outputs get
   L and R at −6.02 dB; left/right = both outputs get that input at 0 dB;
   swap = crossed.
2. **Filter** `preamp` (Gain) on both channels, value = manual preamp, or the
   auto preamp described below.
3. **Filter** one Biquad per enabled EQ band (`eq_<n>`), both channels.
   Types map to Biquad `Peaking`, `Lowshelf`, `Highshelf` (with `q`),
   `Lowpass`, `Highpass`, `Notch`.
4. **Filter** crossover `BiquadCombo` `LinkwitzRileyHighpass` /
   `LinkwitzRileyLowpass` with `order`, both channels.
5. **Filter** per-channel `trim_l`/`trim_r` (Gain with `inverted`, `mute`),
   `delay_l`/`delay_r` (Delay in ms, only when > 0).
6. **Filter** `limiter` (Limiter `clip_limit`, `soft_clip`), both channels.

Main volume and mute are not in the file. They are CamillaDSP's Main fader,
set over the WebSocket and persisted by the statefile.

`devices`: `samplerate`, `chunksize`, `enable_rate_adjust: true`,
`target_level: chunksize`, `adjust_period: 10`, `silence_threshold: -100`,
`silence_timeout: 0` (never pause: pausing would starve the card and some DACs
click), capture/playback as in Architecture. `title` is the instance name.

### Latency compensation

`dspLatencyMs = ceil(1000 × (chunksize + target_level) / samplerate)`
(one capture chunk plus the rate-adjust buffer target), plus
`latencyOffsetMs`. The total is passed to snapclient as `--latency`, so a DSP
zone stays in sync with zones without DSP. The UI shows the figure and the
offset field for fine-tuning by ear.

## Frequency response (`server/src/dsp/response.ts`, pure)

RBJ Audio-EQ-Cookbook biquad coefficients (the same formulas CamillaDSP uses),
magnitude evaluated at 256 log-spaced points from 20 Hz to 20 kHz. Linkwitz-
Riley order N = N/2 cascaded Butterworth sections (Q 0.7071) of the same type.
Returns `{ points: {f, db}[], peakDb }`. Auto preamp =
`−max(0, peakDb)` rounded away from zero to 0.1 dB. Used for both the curve in
the UI and the auto preamp written into the config.

## REW / Equalizer APO import (`server/src/dsp/rew.ts`, pure)

Parses lines like
`Filter  1: ON  PK       Fc   63.0 Hz  Gain  -5.0 dB  Q  4.00`.
Supported: `PK`/`PEQ` → peaking, `LS`/`LSC` → lowshelf, `HS`/`HSC` →
highshelf (Q 0.7071 when the line has none), `LP`/`LPQ` → lowpass, `HP`/`HPQ`
→ highpass, `NO` → notch. `OFF` lines import disabled. Optional `Preamp: -6 dB`
sets a manual preamp. Unknown lines become warnings, not errors. At most 20
bands; extra bands are dropped with a warning.

## Server components

- `server/src/dsp/config.ts`, `response.ts`, `rew.ts` — pure, unit-tested.
- `server/src/dsp/schema.ts` — Zod schemas for `DspSettings`, presets, import.
- `server/src/dsp/wsClient.ts` — `sendCommand(port, command, timeoutMs)`:
  opens a `ws` connection, sends one command, resolves the matching
  `{ "<Cmd>": { result, value } }` reply, closes. Non-`Ok` results throw a
  `CamillaError`. A `LevelStream` class keeps one connection open for meters.
- `server/src/services/camilladsp.ts` — binary and loopback lifecycle:
  `getStatus()` (installed, version, latest v4 version, arch, loopback module
  loaded, configured), `install()` (job), `uninstall()` (refused while any DSP
  is enabled).
  - Arch map: `x64` → `amd64`, `arm64` → `aarch64`, `arm` → `armv7` or
    `armv6` by `process.config.variables.arm_version`. Others: unsupported.
  - Download with `wget` into a `mkdtemp` dir, verify the GitHub asset
    `digest` (`sha256:…`) when the API provides one, `tar -xzf`, locate the
    `camilladsp` executable, `sudo cp` to `/usr/local/bin`, `chmod 755`,
    check `camilladsp --version`.
  - Loopback: write the two module files, `sudo modprobe snd-aloop`. If
    modprobe is refused (older sudoers), the job says a reboot will load the
    module and status shows "configured, not loaded".
- `server/src/services/dsp.ts` — per-instance DSP:
  `get(id)`, `update(id, {enabled, settings})`, `delete(id)` (called from the
  instance delete), `control(id, action)`, `reconcile()` at startup,
  `setVolume/setMute/getLive(id)`, `previewResponse(settings)`.
  - Enable: allocate substream, `camilladsp --check` the generated config in a
    temp file (exit 101 → 400 with CamillaDSP's message), write config + unit,
    daemon-reload, enable + start DSP unit, rewrite the snapclient env with the
    loopback route, restart the snapclient.
  - Update while enabled: check, write config, WebSocket `Reload`; when the
    WebSocket fails or `samplerate`/`chunksize` changed, restart the DSP unit
    (and the snapclient when the sample rate or latency changed).
  - Disable: stop + disable DSP unit, remove its files, free the substream,
    rewrite the snapclient env back to the card, restart the snapclient.
    Settings stay in the row so re-enabling restores them.
- `snapclientInstances.ts` changes: `buildEnvContent` takes an optional DSP
  route `{ subdevice, samplerate, latencyMs }`; `listInstances` adds
  `dsp: { enabled, status }`; `updateInstance` re-generates DSP files when the
  soundcard changes; `deleteInstance` calls `dspService.delete`;
  `controlInstance` also starts/stops/restarts the DSP unit when enabled.
- `diagnostics.ts`: new category `dsp-problem`: DSP enabled but binary
  missing, loopback not loaded, or DSP unit failed.
- Startup: `dspService.reconcile()` rewrites config/unit/env for enabled
  instances whose files differ from what the current code generates, and
  restarts only those.

### API (`/api/dsp`, all behind `authenticateToken`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/status` | binary + loopback status |
| POST | `/install` | install or update CamillaDSP + loopback (job, 202) |
| POST | `/uninstall` | remove binary (job, 202; 409 while any DSP enabled) |
| GET | `/instances/:id` | settings, enabled, subdevice, port, latencyMs, unit status |
| PUT | `/instances/:id` | `{ enabled, settings }` |
| POST | `/instances/:id/:action` | start, stop, restart the DSP unit |
| GET | `/instances/:id/live` | state, volume, mute, load, clipped samples |
| POST | `/instances/:id/volume` | `{ db }` (−60…+12) |
| POST | `/instances/:id/mute` | `{ mute }` |
| GET | `/instances/:id/levels` | SSE: `levels` every 200 ms, `state` every 1 s (ticket auth) |
| GET | `/instances/:id/logs` | DSP unit journal |
| POST | `/response` | `{ settings }` → curve, peakDb, autoPreampDb |
| POST | `/import/rew` | `{ text }` → `{ bands, preampDb?, warnings }` |
| GET/POST | `/presets` | list / create `{ name, settings }` |
| PUT/DELETE | `/presets/:id` | rename-overwrite / delete |

The SSE endpoint opens one WebSocket per stream and closes it when the client
disconnects, following `routes/events.ts`'s per-connection cleanup.

## Sudoers and installer

- `scripts/sudoers.d/snapcast-manager`: add
  `/usr/sbin/modprobe snd-aloop` (exact argv, nothing else).
- `scripts/install.sh` stays DSP-agnostic: it installs the sudoers file as
  today, and the manager's install job does the rest. `/var/lib/snapcast-dsp`
  is created by systemd's `StateDirectory`, and the manager's `ReadWritePaths`
  already covers `/etc`, `/var` and `/usr`, so the installer needs no other
  change.
- `POST /instances/:id/volume` and `/mute` are registered before
  `/instances/:id/:action`, and `:action` is validated as an enum, so the
  routes cannot shadow each other.

## Client

- `client/src/stores/dsp.ts` — status, install, per-instance get/update,
  live volume/mute, response preview (debounced 120 ms), presets, REW import.
- `ClientDashboard.vue`:
  - New **CamillaDSP** `ServiceCard` next to snapclient (install, update,
    uninstall, version, loopback state).
  - Each instance card shows a `DSP` badge (on/off/failed) and a **DSP**
    button linking to the editor. Disabled with a hint when CamillaDSP is not
    installed.
- New view `views/DspEditor.vue`, route `/client/:id/dsp`:
  - Header: instance name, enable toggle, unit status, latency figure, save /
    revert buttons (edits are local until saved).
  - **Live** strip: volume slider + mute (applied immediately), per-channel
    peak/RMS meters from the SSE stream, processing load, clipped-sample
    counter.
  - **Response curve**: SVG, log frequency axis 20 Hz–20 kHz, ±24 dB grid,
    combined curve from `/response`, one draggable handle per enabled band
    (drag = frequency/gain, wheel = Q).
  - **EQ** table: add/remove bands, type, freq, gain, Q, enable.
  - **Channels**: channel mode, per-channel trim, delay, invert, mute.
  - **Crossover**: high-pass / low-pass with frequency and order, plus quick
    templates: *Full range*, *Subwoofer (LP 80 Hz LR4)*, *Satellite
    (HP 80 Hz LR4)*.
  - **Preamp & limiter**: auto/manual preamp (auto value shown), limiter.
  - **Presets**: load, save as, delete. **Import REW**: paste text or pick a
    `.txt` file.
  - **Advanced**: sample rate, latency profile, latency offset.
- i18n: new `dsp` namespace in `locales/en` and `locales/es`; new
  `clientDashboard` keys in both.

## Error handling

- Every id-taking DSP route resolves the instance row first (same rule as
  `snapclientInstances.ts`); unknown id → 404, before any unit name is built.
- `assertValidUnitName` on every derived unit name.
- Invalid settings → 400 via the existing `validate()` middleware.
- `camilladsp --check` failure → 400 with CamillaDSP's first error line.
- WebSocket down (unit stopped, starting) → `/live` returns `running: false`;
  volume/mute → 409 "DSP is not running".
- No free substream → 409. Binary missing on enable → 409 "Install CamillaDSP
  first". Loopback not loaded → 409 with "reboot or run the install again".

## Testing

- Server (`node --test`): config builder per channel mode/filters/devices,
  response math (peaking centre = gain, LR4 at crossover = −6.02 dB, shelf
  asymptotes), REW parser fixtures, schema bounds, latency formula, WebSocket
  client against an in-process `ws` server, DSP service enable/update/disable
  flows with stubbed platform calls (substream allocation, env rewrite, check
  failure, reload fallback), snapclient env with and without DSP route,
  CamillaDSP install arch/asset selection and digest check, routes with
  stubbed services, diagnostics finding.
- Client (Vitest): `DspEditor` smoke test (renders, edits, saves), dsp store,
  ClientDashboard DSP badge/button.
- Not covered here: real audio on hardware (the dev machine is macOS, no
  ALSA). Needs a Pi/Debian check: loopback routing, rate adjust drift over a
  long run, and the latency figure versus a non-DSP zone.

## Out of scope

FIR/convolution, per-channel EQ, more than 2 channels, multi-way active
crossovers inside one instance, CamillaGUI, DSP on the snapserver side.
