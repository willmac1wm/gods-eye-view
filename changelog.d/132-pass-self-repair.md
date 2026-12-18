- A scheduled pattern pass refused by Gemini no longer costs the
  edition (Dec 17, 2026: the 8:00 PM pass was refused once with
  HTTP 429 — the configured model's per-day free-tier quota bucket
  was empty — and that single refusal was the end of the slot; a
  manual retry hours later hit the same wall). The scheduler now
  **repairs the slot itself**: it retries the primary model with
  backoff (+5, +15, +30 minutes, inside the slot's own window),
  then makes **one attempt on a fallback model**
  (`GEMINI_PATTERN_FALLBACK_MODEL`, default `gemini-3.5-flash-lite`
  — quotas are per model, so one model's empty bucket is usually
  not the other's), and only when every attempt is refused posts
  **one flag to #cape-may-dispatch** in Slack (inert unless
  `GEV_PATTERN_SLACK_BOT_TOKEN` is configured) and lets the
  /dispatch failure notice stand. Every attempt is recorded in the
  pattern store with the model it used; the daily dollar cap binds
  across all attempts combined, and a non-refusal outcome (the cap,
  a timeout, a completed pass) ends the ladder immediately.
  Manual one-shot passes are unchanged.
