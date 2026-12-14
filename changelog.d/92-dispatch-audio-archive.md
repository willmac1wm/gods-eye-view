- Dispatch audio archive (sidecar): local receiver drops are archived
  permanently — audio + **local** Whisper transcript + timestamps +
  channel/agency + parsed incident — and searched via `/api/audio/*`
  (transcript text, time, channel). Broadcastify remains banned and is
  not an ingest path; NJSP/OCPD encryption gaps are stated in the
  archive status, not hidden. Design: `docs/AUDIO-ARCHIVE.md`.
- Audio archive, lessons round (same PR): transcript hygiene stack —
  raw Whisper output kept verbatim beside the cleaned transcript, with
  every hallucination / prompt-echo / repetition / garbage filter and
  phonetic fix (data table: `app/phonetic_fixes.json`) logged per
  record; prompt discipline (place names + unit designators only, no
  incident words — test-asserted); real per-segment confidence instead
  of a constant; spoken-dispatch extractor (`radio_parse`) so radio
  transcripts get a populated `parsed_json`; sensitive-call flagging;
  bounded-backoff transcription retry with backfill escalation;
  per-channel heartbeat + silence states in `/api/audio/status` under
  an explicit external-watchdog contract; per-call clips
  (`?clip=<start>,<end>`, 2 s pre-roll / 4 s tail).
