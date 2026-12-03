# ALSA mixer page

## Problem

A muted ALSA control silences a zone with no visible cause. On the Wyse,
the PCH headphone output only played a faint click until `Master` was
unmuted from a terminal. Today the panel only offers volume sliders per
instance. It shows no mute switches and no enum options such as `Auto-Mute
Mode`, and it does not cover cards without an instance. Its volume slider
also never unmutes.

Snapclient always plays through ALSA (`hw:N,D`), so the ALSA mixer is
where hardware volume and mute live on every supported host.

## Decisions

- **One page**, `/client/mixer` ("ALSA mixer"), in the client menu. It
  has one tab per sound card, like `alsamixer`'s card switch, and lists
  cards even if no zone uses them. The route is under `/client`, so
  client-only installs reach it with no redirect change.
- **Playback view only.** It shows playback volumes, playback switches
  (mute) and playback enums (`Auto-Mute Mode`, `Channel Mode`). Capture
  controls (`cvolume`, `cswitch`, `cenum`) are hidden. A control that has
  both shows only its playback part.
- **One slider per control.** It moves every channel together. When the
  channels differ, the row shows an "L/R differ" badge and an "Adjust L/R"
  button that opens one slider per channel.
- **Apply at once, save automatically.** Each change runs `amixer sset`
  immediately. The server runs `alsactl store` 1 s after the last change
  (one debounce timer per server process), so settings survive a reboot.
- **Read and write with `amixer`.** `amixer -D hw:CARD=<id> scontents` reads
  every simple control of a card in one call. `amixer -D hw:CARD=<id> -q
  sset '<name>',<index> playback …` writes one, as argv with no shell.
  `alsa-utils` is installed since v0.5.1.
- **The instance panel loses its sliders.** Each instance with a mixer
  card gets an "Open mixer" link to `/client/mixer?card=<id>`. The old
  `GET/POST /api/snapclient-instances/alsa/:cardId` endpoints and their
  store methods are removed. Only that panel used them.
- **Out of scope:** an equalizer. No supported DAC has one in hardware, so
  it would be software per zone (an ALSA LADSPA plugin integrated with the
  launcher). That needs its own design.

## Data model (`shared/alsaMixer.ts`)

```ts
interface MixerCard { number: number; id: string; name: string; port: string | null }
interface MixerChannel { name: string; value: number; percent: number; db: number | null }
interface MixerControl {
  name: string;
  index: number;
  volume: { min: number; max: number; channels: MixerChannel[] } | null;
  switch: { channels: { name: string; on: boolean }[] } | null;
  enumeration: { items: string[]; current: string } | null;
}
type MixerChange =
  | { name: string; index: number; percent: number }          // all channels
  | { name: string; index: number; percents: number[] }       // one per channel, in order
  | { name: string; index: number; on: boolean }              // every channel's switch
  | { name: string; index: number; item: string };            // enum item
```

`port` is the by-path label of the card (`USB 1.2`, `PCI 00:0e.0`) when it
has one, so identical Apple adapters can be told apart.

## API (`/api/alsa-mixer`, authenticated)

- `GET /cards` returns `{ cards: MixerCard[] }` from `/proc/asound/cards`
  and `/dev/snd/by-path`.
- `GET /cards/:cardId/controls` returns `{ controls: MixerControl[] }`.
- `PUT /cards/:cardId/controls` takes a `MixerChange` body and returns
  `{ control: MixerControl }`, re-read after the write.

`cardId` must match `/^[A-Za-z0-9_-]+$/` and exist in `/proc/asound/cards`.
The server only writes a control that the card currently lists, with
`(name, index)` and the needed capability. An `item` must be one of that
control's items, and `percents` must have one entry per channel. Anything
else returns 400, and an unknown card or control returns 404. Percent values
are integers from 0 to 100.

## Parsing `scontents`

Each block starts with `Simple mixer control '<name>',<index>`. The parser
reads:

- `Capabilities:` tokens. `pvolume`/`volume` mean volume. `pswitch`/`switch`
  mean switch. `enum` (not `cenum`) means enumeration.
- `Limits:` for `Playback` min/max, or the plain form for common volumes.
- channel lines such as `Front Left: Playback 103 [86%] [-17.00dB] [on]`.
  Lines that say `Capture` are skipped. A mono line can omit the value
  (`Mono: Playback [on]`).
- `Items:` (quoted list) and `Item0:` for enumerations.

Blocks with none of the three playback capabilities are dropped. Fixtures
come from real `amixer` output for HDA Intel (Realtek) and the Apple USB-C
adapter.

## UI

- Card tabs: card name plus its port label. The `card` query selects the
  tab, and defaults to the first card.
- Control rows: name and index (when > 0), a mute toggle (when the control
  has a switch), a slider with percent and dB, the "L/R differ" badge with
  "Adjust L/R", and a select for enums. Switch-only and enum-only controls
  show just those parts.
- Sliders send changes at most every 150 ms while dragging, then once on
  release. A failed write shows a toast and re-reads the card.
- A refresh button, and a re-read when the window regains focus, pick up
  changes made in a terminal.
- English and Spanish strings, theme tokens only.

## Errors

- No cards: empty state, "No sound cards found".
- `amixer` missing: `ExecError` says `amixer not found`. The page shows it,
  plus a note that `alsa-utils` is required.
- `alsactl store` failure is logged and does not fail the write, the same
  as today.

## Testing

- Parser unit tests on the fixtures: capabilities, joined and stereo
  channels, dB missing, switch-only, enum, capture-only dropped, mixed
  playback and capture.
- Service tests with `run` stubbed: exact `amixer` argv for each change
  kind, validation errors, and a debounced `alsactl store` that runs once
  after several writes.
- Route tests: status codes and bodies.
- Client: store, page (tabs, query card, toggle, enum, L/R expand), and the
  instance panel link.
