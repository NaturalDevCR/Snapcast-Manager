# CamillaDSP Integration Implementation Plan

> **For agentic workers:** executed inline in the session that wrote it (user asked for autonomous execution of every phase). Steps use checkbox (`- [ ]`) syntax for tracking. Each task: write failing tests, implement, run `cd server && npm test` (or `cd client && npx vitest run`), commit.

**Goal:** Optional per-snapclient CamillaDSP stage, installed and controlled from Snapcast Manager (spec: `docs/superpowers/specs/2026-12-16-camilladsp-integration-design.md`).

**Architecture:** snapclient → snd-aloop substream N → one CamillaDSP unit per instance → real card. Server owns all DSP logic (config generation, response math, REW parsing, WebSocket control); `shared/` gets types only; the client is a thin editor over `/api/dsp`.

**Tech Stack:** Express 5 + TypeScript + better-sqlite3 + zod + ws (server, `node --test`), Vue 3 + Pinia + vue-i18n + Tailwind (client, Vitest).

## Global Constraints

- CamillaDSP major version 4 only; binary at `/usr/local/bin/camilladsp`.
- DSP unit `snapclient-manager-<id>-dsp.service`, config `/etc/snapclient-manager/dsp/<id>.yml`, statefile `/var/lib/snapcast-dsp/<id>.yml`, WebSocket `127.0.0.1:18740+N`, N = substream 0–7.
- Every privileged call goes through `platform/exec.ts` `run()` (no shell), unit names through `assertValidUnitName`.
- Id-taking functions resolve the DB row first and return `null`/`false` when missing (routes → 404).
- `shared/*.ts` stays type-only (`import type` everywhere).
- New UI strings in both `locales/en` and `locales/es`.

---

### Task 1: Shared types and migration 8
**Files:** Create `shared/dsp.ts`; modify `server/src/database/migrations.ts`, `server/src/database.test.ts`.
**Produces:** `DspSettings`, `EqBand`, `EqBandType`, `CrossoverSide`, `ChannelSettings`, `ChannelMode`, `DspPresetSettings`, `DspPreset`, `DspInstanceView`, `DspLiveState`, `DspLevels`, `DspStatus`, `ResponsePoint`, `ResponseResult`, `RewImportResult`; tables `dsp_settings`, `dsp_presets`.
- [ ] Test: fresh DB has both tables with the spec's columns; `subdevice` UNIQUE.
- [ ] Implement migration version 8, `isApplied` = both tables exist.
- [ ] Run server tests, commit `feat(dsp): add DSP types and tables`.

### Task 2: Frequency response math
**Files:** Create `server/src/dsp/response.ts`, `server/src/dsp/response.test.ts`.
**Produces:** `computeResponse(settings: DspSettings, points?: number): ResponseResult`, `autoPreampDb(settings): number`, `biquadMagnitudeDb(type, freq, gain, q, f, fs)`.
- [ ] Tests: peaking at its own freq = gain (±0.05 dB); far from freq ≈ 0; LR4 high-pass at crossover freq = −6.02 dB; low shelf at 20 Hz ≈ gain; disabled bands ignored; auto preamp = −peak rounded to 0.1 dB away from zero, 0 when peak ≤ 0.
- [ ] Implement RBJ cookbook, 256 log points 20 Hz–20 kHz.
- [ ] Commit `feat(dsp): compute frequency response and auto preamp`.

### Task 3: CamillaDSP config builder and latency
**Files:** Create `server/src/dsp/config.ts`, `server/src/dsp/config.test.ts`, `server/src/dsp/defaults.ts`.
**Produces:** `defaultDspSettings(): DspSettings`, `buildCamillaConfig(settings, ctx: { subdevice: number; playbackDevice: string; title: string }): CamillaConfig`, `serializeCamillaConfig(cfg): string` (comment header + JSON), `dspLatencyMs(settings): number`, `loopbackPlaybackDevice(n)`, `loopbackCaptureDevice(n)`, `dspPort(n)`, constants `DSP_BASE_PORT = 18740`, `DSP_MAX_SUBDEVICES = 8`.
- [ ] Tests: devices block (capture loopback DEV=0 SUBDEV=N S32_LE 2ch; playback card; rate adjust on; target_level = chunksize); no mixer for stereo; mono/left/right/swap mappings; preamp uses auto value; band type mapping; disabled bands skipped; crossover BiquadCombo; delay only when > 0; trim invert/mute; limiter on/off; pipeline order; latency `ceil(1000*(2*chunk)/rate)+offset`.
- [ ] Implement, commit `feat(dsp): generate CamillaDSP config`.

### Task 4: REW / Equalizer APO parser
**Files:** Create `server/src/dsp/rew.ts`, `server/src/dsp/rew.test.ts`.
**Produces:** `parseRewFilters(text: string): RewImportResult`.
- [ ] Tests: PK line, LSC/HSC with Q, LS/HS without Q → 0.7071, LP/HP/LPQ/HPQ, NO, OFF → disabled, Preamp line, `None` type skipped silently, garbage → warning, >20 bands truncated with warning, CRLF input.
- [ ] Implement, commit `feat(dsp): import REW filter files`.

### Task 5: Zod schemas
**Files:** Create `server/src/dsp/schema.ts`, `server/src/dsp/schema.test.ts`.
**Produces:** `dspSettingsSchema`, `updateDspBodySchema` (`{ enabled: boolean; settings: DspSettings }`), `presetBodySchema`, `presetSettingsSchema`, `volumeBodySchema`, `muteBodySchema`, `rewImportBodySchema`, `responseBodySchema`, `dspActionParamsSchema`.
- [ ] Tests: defaults pass; each bound rejects (freq ≥ samplerate/2, gain ±24, q, 21 bands, crossover order 3, chunksize 4096, samplerate 22050).
- [ ] Implement, commit `feat(dsp): validate DSP settings`.

### Task 6: WebSocket client
**Files:** Create `server/src/dsp/wsClient.ts`, `server/src/dsp/wsClient.test.ts`.
**Produces:** `sendCommand<T>(port: number, command: string | Record<string, unknown>, timeoutMs = 2000): Promise<T>`, `class CamillaError`, `class LevelStream { constructor(port); start(onLevels, onState, onError); stop() }`.
- [ ] Tests (in-process `WebSocketServer` on port 0): bare-string command returns `value`; object command; non-Ok result throws `CamillaError` with message; timeout; connection refused rejects; LevelStream polls `GetSignalLevels` and stops cleanly.
- [ ] Implement, commit `feat(dsp): talk to CamillaDSP over WebSocket`.

### Task 7: CamillaDSP binary and loopback service
**Files:** Create `server/src/services/camilladsp.ts`, `server/src/services/camilladsp.test.ts`; modify `scripts/sudoers.d/snapcast-manager`.
**Produces:** `camillaDspService.getStatus(): Promise<DspStatus>`, `.install(): Promise<string>` (job body), `.uninstall(): Promise<string>`, `.isInstalled()`, `.checkConfig(content: string): Promise<{ ok: true } | { ok: false; error: string }>`, `.isLoopbackLoaded()`, pure helpers `camillaAssetName(arch, armVersion)`, `selectV4Release(releases)`, `parseCamillaVersion(stdout)`.
- [ ] Tests: asset name per arch (x64, arm64, arm v6/v7, unsupported), newest v4 release chosen and v5 ignored, digest mismatch aborts install, install argv sequence (wget, tar, sudo cp, chmod), module files written, modprobe refusal → message mentions reboot, uninstall refused while a DSP row is enabled, checkConfig maps exit code to first error line.
- [ ] Add `snapmanager ALL=(root) NOPASSWD: /usr/sbin/modprobe snd-aloop` to sudoers.
- [ ] Commit `feat(dsp): install CamillaDSP and the loopback module`.

### Task 8: Per-instance DSP service and snapclient integration
**Files:** Create `server/src/services/dsp.ts`, `server/src/services/dsp.test.ts`; modify `server/src/services/snapclientInstances.ts` (+ test), `shared/snapclientInstances.ts`.
**Consumes:** Tasks 1–7. **Produces:** `dspService.get(id)`, `.update(id, body)`, `.remove(id)`, `.control(id, action)`, `.getLive(id)`, `.setVolume(id, db)`, `.setMute(id, mute)`, `.getLogs(id)`, `.reconcile()`, `.levelStream(id)`, `.listPresets/createPreset/updatePreset/deletePreset`, pure `buildDspServiceContent(instance, subdevice)`; `buildEnvContent(instance, dspRoute?)` exported from snapclientInstances; `SnapclientInstance.dsp?: { enabled: boolean; status: string }`.
- [ ] Tests: enable allocates lowest free substream, writes config + unit, starts DSP, rewrites env to loopback with `--sampleformat` and `--latency`, restarts snapclient; 9th enable → 409-style error; check failure aborts before any write; update while enabled reloads over WS, falls back to restart; samplerate change restarts both; disable stops/removes, frees substream, restores env; instance delete removes DSP; control acts on both units; reconcile rewrites only differing files; unknown id → null.
- [ ] Commit `feat(dsp): route snapclient instances through CamillaDSP`.

### Task 9: Routes, registration, startup
**Files:** Create `server/src/routes/dsp.ts`, `server/src/routes/dsp.test.ts`; modify `server/src/index.ts`.
- [ ] Tests with stubbed services: 404 unknown id, 400 bad settings, 409 mapping for `DspConflictError`, volume/mute not shadowed by `:action`, `/response` and `/import/rew` shapes, presets CRUD.
- [ ] Implement, register `app.use('/api/dsp', dspRouter)`, call `dspService.reconcile()` at startup after unit migration.
- [ ] Commit `feat(dsp): expose the DSP API`.

### Task 10: Diagnostics
**Files:** Modify `server/src/services/diagnostics.ts` (+ test).
- [ ] Test: enabled DSP + missing binary / loopback not loaded / failed unit → `dsp-problem` findings; none when DSP unused.
- [ ] Commit `feat(diagnostics): report DSP problems`.

### Task 11: Client store and dashboard integration
**Files:** Create `client/src/stores/dsp.ts` (+ test), `client/src/locales/{en,es}/dsp.json`; modify `client/src/i18n.ts` if namespaces are listed, `client/src/views/ClientDashboard.vue`, `client/src/locales/{en,es}/clientDashboard.json`, `client/src/router/index.ts`, ClientDashboard smoke test.
- [ ] Store tests (mock `fetchApi`), dashboard test: CamillaDSP card renders, DSP badge and button per instance.
- [ ] Commit `feat(client): manage CamillaDSP from the client dashboard`.

### Task 12: DSP editor view
**Files:** Create `client/src/views/DspEditor.vue`, `client/src/components/dsp/ResponseCurve.vue`, `client/src/components/dsp/LevelMeter.vue`, `client/src/views/__tests__/DspEditor.smoke.test.ts`, `client/src/components/dsp/__tests__/ResponseCurve.test.ts`.
- [ ] Tests: editor loads settings, adds a band, save calls PUT, enable toggle, REW import merges bands, preset save; curve maps freq/gain to coordinates and emits band updates on drag.
- [ ] Commit `feat(client): add the DSP editor`.

### Task 13: Docs
**Files:** `README.md` (feature bullet), `docs/api.md` (DSP endpoints), `SECURITY.md` (WebSocket note), `docs/player-setup.md` or `docs/troubleshooting.md` (loopback/reboot note).
- [ ] Commit `docs: document CamillaDSP support`.

### Task 14: Verification
- [ ] `cd server && npm test && npm run build`; `cd client && npx vitest run && npm run build`; `npm run lint` at root; `bash scripts/check-no-shell-injection.sh`.
- [ ] Run the app locally and check the dashboard card and editor in the browser.
