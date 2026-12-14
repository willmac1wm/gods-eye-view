# Dispatch Audio Archive — design

Recording-first: **the archive is the product.** Every dispatch call the
local receiver hears becomes a permanent, searchable archive record —
audio file + local transcript + timestamps + channel/agency + the parsed
incident it produced — retrievable later by time, by channel/agency, and
by transcript text.

Implementation: `sidecar/app/audio_archive.py` (store, ingest,
transcription, search), `sidecar/app/audio_hygiene.py` (filters,
phonetic table, prompt vocabulary, sensitivity, confidence),
`sidecar/app/radio_parse.py` (spoken-dispatch extractor), HTTP surface
in `sidecar/main.py` under `/api/audio/*`, proxied by the Node app via
`server/providers/sidecar.js` (mount `/api/audio`). Tests:
`sidecar/tests/test_audio_archive_offline.py` +
`sidecar/tests/test_audio_archive_hygiene_offline.py`.

## Source rules (hard)

- **Ingest is a local receiver feed only.** SDRTrunk / a recorder script
  on Legion drops audio files into the ingest folder (below). No network
  stream is opened by this code, ever.
- **Broadcastify is banned** (William was kicked off, Dec 10, 2026). No
  Broadcastify ingest, fallback, credential, or config exists in this
  pipeline. The Dec 2026 audit trail is at the end of this document.
- **Transcription is local only** — faster-whisper on the host, or an
  operator-supplied local STT command (`AUDIO_WHISPER_CMD`, the same
  pattern as the ATC ingest's `ATC_WHISPER_CMD`). Never a cloud speech
  API, never OpenAI Whisper API.

## Pipeline

```
receiver (SDRTrunk / recorder, Legion — hardware pending)
  │  drops .mp3/.wav/.m4a/.ogg/.flac + optional .json sidecar
  ▼
AUDIO_INGEST_DIR ──scan (60 s loop + CLI)──► ingest_file()
  │                                            │ copy → archive layout
  │                                            │ ffprobe duration
  │                                            ▼
  │                                     audio_segments row (status=archived)
  │                                            │ local Whisper (VAD on,
  │                                            │ 30 s windows, disciplined
  │                                            │ prompt — see below)
  │                                            ▼
  │                              hygiene: raw transcript kept verbatim,
  │                              cleaned transcript stored + searched,
  │                              every filter/fix action logged;
  │                              real per-segment confidence;
  │                              sensitivity flag; dispatch_parse →
  │                              radio_parse fallback → parsed_json
  │                                            │
  ▼                                            ▼
processed/ (drop moved aside)        searchable archive (permanent)
```

Recording-first means the audio is archived **before** transcription is
attempted: if no transcriber is available the record stays
`status='archived'` and `backfill_transcripts()` fills transcripts in
later. A call is never lost because Whisper was down. Failed attempts
are booked, not silent: `transcribe_attempts` + `next_retry_ms` follow
a bounded exponential backoff (60 s, 120 s, cap 1 h,
`TRANSCRIBE_MAX_ATTEMPTS = 3`); the background loop retries only what
is due, and after the budget is spent the segment rests in the backfill
pool for the operator escalation (`backfill` CLI / function), which
ignores the schedule.

### Ingest plug-in points (no rebuild when the receiver arrives)

1. **File drop (primary).** The receiver writes into `AUDIO_INGEST_DIR`
   (default `sidecar/data/audio-ingest/`). Two naming/metadata options:
   - Filename: `<channel_id>__<anything>.<ext>` — e.g.
     `county-public-safety__20261213-143205.mp3`.
   - Sidecar JSON: same stem, `.json` — `{channel_id, agency,
     started_at_ms | started_at (ISO), incident_id, source}`.
   Start time falls back to the file's mtime. Unknown channels are left
   in place and reported, never guessed. Processed drops move to
   `ingest/processed/`. Re-drops are idempotent (segment_key =
   sha256(audio bytes) + start time).
2. **CLI.** `python -m app.audio_archive ingest <file> --channel <id>
   [--agency X] [--at-ms N] [--incident ID]`, plus `scan`, `search`,
   `status` subcommands — for manual archiving and for receiver scripts
   that prefer to hand files over explicitly.
3. **Direct API.** `audio_archive.ingest_file(...)` from any sidecar
   module (a future SDRTrunk-API watcher plugs in here).

SDRTrunk itself records per-talkgroup calls with metadata; pointing its
recording directory (or a small mover script) at the drop folder is the
entire integration. Nothing in the archive changes when the hardware
lands.

## Record schema (`audio_archive.db`, table `audio_segments`)

| field | meaning |
|---|---|
| `id` | archive id; the record's `call_key` is `call:<id>` |
| `segment_key` | sha256(audio bytes) + start ms — idempotency key |
| `channel_id`, `agency` | receiver channel (talkgroup/feed) + agency |
| `started_at_ms`, `ended_at_ms`, `duration_s` | call window (ms epoch UTC) |
| `audio_relpath`, `audio_format`, `audio_bytes` | file under `AUDIO_ARCHIVE_DIR` |
| `source`, `source_detail` | `receiver` / `file-drop` / `manual` / `test` + drop filename |
| `status` | `archived` (audio stored) → `transcribed` |
| `transcript` | the **cleaned** transcript (hygiene applied) — this is what FTS searches |
| `transcript_raw` | the verbatim Whisper output, never rewritten |
| `transcript_json` | cleaned segments `[{start_s, end_s, text, avg_logprob, no_speech_prob}]` |
| `hygiene_json` | every filter/fix action taken on this record, with reasons |
| `confidence_json` | real confidence summary from the engine's per-segment signals |
| `sensitive`, `sensitivity_json` | sensitive-call flag + matched categories (medical / juvenile / domestic) |
| `language`, `whisper_model` | transcription provenance |
| `parsed_json` | structured extraction — `dispatch_parse` (typed grammar) or `radio_parse` (spoken fallback): units, address, municipality, nature |
| `incident_id` | linked incident/call id when known (receiver metadata or later match) |
| `transcribe_attempts`, `next_retry_ms` | retry bookkeeping (bounded backoff, then the backfill pool) |
| `created_at_ms` | when the record entered the archive |

Plus `channels` (the registry: id, name, agency, kind, `encrypted`,
note), `channel_activity` (per-channel last-audio / last-decoded
heartbeats) and `audio_segments_fts` (FTS5 over `transcript`,
trigger-synced).

## Transcript hygiene — lessons from the legacy pipeline, improved

The quarantined legacy (Broadcastify) pipeline had a hard-won
transcript stack; the archive implements its lessons in
`sidecar/app/audio_hygiene.py`, with one structural improvement: **the
old system overwrote its only transcript with regex "cleaning" and
stored a flat 0.65 confidence constant on every record. This archive
keeps raw and cleaned side by side, logs every action, and stores the
engine's real signals.**

- **VAD / no-speech filtering.** faster-whisper runs with VAD on, and
  any segment whose `no_speech_prob` exceeds 0.8 is dropped — as a
  logged action, not a silent deletion.
- **Hallucination filter.** Known dead-air phrases ("thank you for
  watching", "please subscribe", …) drop the segment. **Prompt-echo
  detection:** a segment whose tokens overlap the initial prompt ≥ 80%
  is the model reading its own instructions back — dropped, logged.
- **Repetition filter.** A segment whose unique/total word ratio falls
  below 0.35 (or that exactly repeats an earlier segment) is a Whisper
  loop — dropped, logged.
- **Non-ASCII garbage check.** Segments that are mostly decode junk
  (garbage-character ratio > 0.25) are dropped, logged.
- **Phonetic-fix table as data.** `sidecar/app/phonetic_fixes.json` —
  one obvious file a human can extend. Seeded from the legacy table
  ("real grand" → Rio Grande, "quinn 72" → Quint 72, GSP milepost
  patterns) plus this archive's own observed garbles ("Cape Lake Horde
  House" → Cape May Court House, "cat-sized vessel" → capsized vessel,
  "Grade 8 Harbor" → Great Egg Harbor, "ralph 9" → Route 9). Fixes
  apply to the cleaned transcript only and are logged per record.
- **Prompt discipline.** The Whisper initial prompt is built from the
  county's place names + unit designators ONLY
  (`audio_hygiene.build_prompt()`). Incident/nature vocabulary is
  excluded by construction and a test asserts no incident keyword ever
  appears in the built prompt — on dead air the model echoes its
  prompt, and the legacy system manufactured fake structure fires that
  way before it learned this rule.
- **Real confidence.** Each segment stores faster-whisper's actual
  `avg_logprob` / `no_speech_prob`; the record's `confidence_json`
  summarizes them (mean/min logprob, mean/max no-speech). Where a
  transcriber supplies no signals (the `AUDIO_WHISPER_CMD` path), the
  fields are absent — never a constant standing in for a measurement.
- **Chunking + offset math.** Recordings longer than ~35 s are
  transcribed in 30 s windows; each segment's true start = window
  offset + its offset within the window, so timestamps stay on the
  block timeline.
- **Sensitive-call flagging.** Regex categories (medical / juvenile /
  domestic) set `sensitive` + `sensitivity_json` on the record. Flag
  only: the archive keeps the true record; the flag exists so the
  publishing layer can keep such calls out of public products, the
  same gating the legacy pipeline applied.
- **Radio extraction.** `sidecar/app/radio_parse.py` is the fallback
  extractor for spoken dispatches ("County Dispatch to Station 51…
  respond to 412 Bayshore Road, Middle Township, for a reported brush
  fire") — units, address, town, nature, time-out — filling
  `parsed_json` for radio traffic the typed grammar cannot read. It
  reuses the typed grammar's qualifier/call-type/severity tables and,
  like it, returns None rather than guessing.

## Liveness: the heartbeat + watchdog contract

The legacy pipeline's fatal flaw was not technical — it **healed
silently and told no one**, and sat dead for two months. This archive
makes liveness a first-class, pollable output instead:

- `channel_activity` tracks, per channel, `last_audio_ms` (newest call
  the receiver produced) and `last_decoded_ms` (newest call the
  transcription pipeline decoded) — "are we hearing anything?" kept
  separate from "was there an incident?", as the legacy code learned
  to do.
- `GET /api/audio/status` reports per channel
  `heartbeat: {last_audio_ms, last_decoded_ms, silence_state,
  silent_for_s, silence_threshold_s}` where `silence_state` is one of
  `ok`, `silent`, `awaiting_transcription`, `waiting_on_receiver`,
  `encrypted`; and a top-level `watchdog: {silence_threshold_s,
  silent_channels, awaiting_transcription_channels}` block.
- **Contract:** an external watchdog polls `/api/audio/status` and
  alarms on `watchdog.silent_channels` being non-empty (a channel with
  no decoded audio for longer than `AUDIO_SILENCE_THRESHOLD_S`,
  default 3600 s). The archive itself never pages anyone and never
  silently self-heals around a dead source: silence is a reported
  state, not an event that scrolls past in a log.

### Storage layout

```
sidecar/data/
  audio_archive.db                 index + transcripts (SQLite)
  audio-archive/YYYY/MM/DD/<channel_id>/<id>.<ext>   the audio itself
  audio-ingest/                    receiver drop folder (+ processed/)
```

### Retention posture

**Permanent by design.** No code path in this module deletes a record or
an audio file; there is no TTL, no rotation, no pruning job. The archive
is the institutional memory of county dispatch audio — storage grows
~linearly with call volume (a 30 s dispatch clip is a few hundred KB),
and any future retention change is a policy decision for William, not a
default in code.

## Search interface

Sidecar (loopback 8120), proxied by the Node app at the same paths:

| route | returns |
|---|---|
| `GET /api/audio/status` | counts, per-channel totals + heartbeats + silence states, `watchdog` block, `state` (`waiting_on_receiver` until the first call lands), channel registry, coverage notes |
| `GET /api/audio/search?q=&channel=&agency=&from_ms=&to_ms=&limit=` | transcript full-text (FTS5 over the **cleaned** transcript) + time/channel/agency filters, newest first |
| `GET /api/audio/recent?limit=&channel=` | newest records |
| `GET /api/audio/<id>` | one record as JSON (incl. `audio_url`, `segments`, `parsed`, raw + cleaned transcripts, `hygiene`, `confidence`, `sensitivity`) |
| `GET /api/audio/<id>.<ext>` | the audio bytes themselves |
| `GET /api/audio/<id>.<ext>?clip=<start_s>,<end_s>` | just that slice of the call as WAV, with standard padding (2 s pre-roll / 4 s tail, clamped to the recording) — for playback/export of one call inside a longer recording |

The `<id>.<ext>` shape is deliberate: the Node sidecar proxy's allowlist
accepts a single path segment after the mount, and the proxy is
binary-safe (ArrayBuffer → Buffer, upstream content-type passes
through). Note the proxy's 8 MB response cap — sized for dispatch clips;
a future long-form recording path would need a range-capable route.

A map layer / archive browser UI is a follow-up (it needs the AGENTS.md
layer checklist: catalog, token, i18n). The API above is the contract it
will consume. Public display of archive content inherits the existing
guardrails (block-level addresses only, no patient details) — rounding
happens at the publishing layer; the archive keeps the true record.

## Coverage honesty

- NJICS county police / fire / EMS talkgroups are **in the clear**
  (receivability verified Dec 4, 2026) — a local receiver archives them.
- **NJ State Police is encrypted** (2026 change), and **Ocean City PD is
  encrypted**. Upper, Dennis, Woodbine, West Cape May and Cape May Point
  have no municipal police department — NJSP covers them — so **there is
  no police audio for those towns and there never will be** from any
  receiver. The channel registry carries `njsp-troop-c` as
  `encrypted: true` so `/api/audio/status` states the gap instead of
  implying coverage.
- Until William's receiver hardware exists, the archive is empty and
  `status` says `waiting_on_receiver`. Nothing is backfilled from any
  external service.

## Broadcastify audit (Dec 13, 2026) — what was found, what is staged

**This repo (willmac1wm/gods-eye-view):** no functional Broadcastify
ingest, stream URL, or credential config exists. Every mention is a
prohibition ("not used", "banned", "not an upstream") in docs, comments
and the audio-URL allowlist — except two stale user-facing labels that
implied Broadcastify is a (paused) source; those are removed in the
companion cleanup PR:

- `server/providers/local/index.js` — the "scanner feed is currently
  paused" note named Broadcastify; it now says local SDR ingest is not
  online yet.
- `server/providers/local/legalPages.js` — the FAQ's upstream list named
  "Broadcastify/Fire Wire"; it now names Fire Wire (local SDR).

The curated feed table in `server/providers/firewireRadio.js` keeps the
legacy numeric feed ids solely as join keys against the Fire Wire
snapshot (the Fire Wire store keys its feeds by them); they are not
Broadcastify configuration and no stream is fetched with them.

**Legion (read-only check, Dec 13, 2026 — nothing changed):**

- Fire Wire app (`C:\cape-dispatch\firewire\.env`):
  `BROADCASTIFY_ENABLED = false` — the source is **off**. Three dormant
  `BROADCASTIFY_*` entries (stream URL, username, password) are still
  present in the file (values not read or recorded).
- Scheduled tasks `BcfyRefreshNow` and `BroadcastifyTokenRefresh` are
  **Disabled**. Nothing on Legion is currently configured to pull a
  Broadcastify stream; the Dec 10 snapshot (all feeds silent since
  Oct 9–10) is consistent with that.
- Dormant code remains on disk: `app\sources\broadcastify_audio.py`,
  `app\sources\bcfy_url.py` (+ a `.bak`), ~13 `bcfy_*.py` helper scripts,
  `scripts\find_bcfy_api.py`, `scripts\test_bcfy_login*.py`,
  `tools\bcfy_calls_live.py`, and the duplicate tree `C:\capemay-scanner\`.

**Staged Legion removal — prepared, NOT executed** (needs William's
go-ahead; takes effect around a CapeMayFireWire restart, which is also
his call):

1. Remove the four `BROADCASTIFY_*` lines from
   `C:\cape-dispatch\firewire\.env` (kills the stored credentials).
2. Quarantine (move, don't delete) `broadcastify_audio.py`, `bcfy_url.py`
   and the `bcfy_*.py` / `test_bcfy_login*.py` helpers out of the Fire
   Wire tree.
3. Retire the duplicate tree `C:\capemay-scanner\`.
4. Delete the disabled `BcfyRefreshNow` / `BroadcastifyTokenRefresh`
   scheduled tasks.
5. Restart `CapeMayFireWire` on William's word and verify
   `/api/firewire-radio` still reports its (SDR-quiet) state.
