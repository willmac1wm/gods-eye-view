# Dispatch Audio Archive — design

Recording-first: **the archive is the product.** Every dispatch call the
local receiver hears becomes a permanent, searchable archive record —
audio file + local transcript + timestamps + channel/agency + the parsed
incident it produced — retrievable later by time, by channel/agency, and
by transcript text.

Implementation: `sidecar/app/audio_archive.py` (store, ingest,
transcription, search), HTTP surface in `sidecar/main.py` under
`/api/audio/*`, proxied by the Node app via `server/providers/sidecar.js`
(mount `/api/audio`). Tests: `sidecar/tests/test_audio_archive_offline.py`.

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
  │                                            │ local Whisper
  │                                            ▼
  │                              transcript + segment timestamps stored,
  │                              FTS5 index updated, dispatch_parse.parse()
  │                              → parsed_json (units / municipality / nature)
  │                                            │
  ▼                                            ▼
processed/ (drop moved aside)        searchable archive (permanent)
```

Recording-first means the audio is archived **before** transcription is
attempted: if no transcriber is available the record stays
`status='archived'` and `backfill_transcripts()` fills transcripts in
later. A call is never lost because Whisper was down.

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
| `transcript`, `transcript_json` | full text + `[{start_s, end_s, text}]` segments |
| `language`, `whisper_model` | transcription provenance |
| `parsed_json` | `dispatch_parse.parse()` output — units, municipality, call type |
| `incident_id` | linked incident/call id when known (receiver metadata or later match) |
| `created_at_ms` | when the record entered the archive |

Plus `channels` (the registry: id, name, agency, kind, `encrypted`,
note) and `audio_segments_fts` (FTS5 over `transcript`, trigger-synced).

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
| `GET /api/audio/status` | counts, per-channel totals, `state` (`waiting_on_receiver` until the first call lands), channel registry, coverage notes |
| `GET /api/audio/search?q=&channel=&agency=&from_ms=&to_ms=&limit=` | transcript full-text (FTS5) + time/channel/agency filters, newest first |
| `GET /api/audio/recent?limit=&channel=` | newest records |
| `GET /api/audio/<id>` | one record as JSON (incl. `audio_url`, `segments`, `parsed`) |
| `GET /api/audio/<id>.<ext>` | the audio bytes themselves |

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
