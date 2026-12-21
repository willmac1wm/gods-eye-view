- Add JSON parse failures (`reply was not JSON`) to the Daily Dispatch
  scheduled-pass self-repair ladder alongside Gemini HTTP 429/503 refusals
  (Dec 18, 2026: the 8:00 AM pass completed, spent $0.1051, and dropped its
  reply as non-JSON, leaving no Morning edition until a manual pass succeeded).
  Unparseable scheduled passes now retry on the configured backoff (+5, +15,
  +30 minutes) and make one fallback-model attempt
  (`GEMINI_PATTERN_FALLBACK_MODEL`, skipped if equal to primary), record each
  attempt via `recordAttempt` with model and `reply-not-json` reason (rendered
  in plain language on `/dispatch`), enforce the daily USD cap across all
  attempts combined, and fire the Slack flag if the ladder exhausts. Valid JSON
  with zero notes and manual one-shot passes are unchanged.
