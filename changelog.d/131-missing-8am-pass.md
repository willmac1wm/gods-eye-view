- A scheduled pattern pass that never runs is no longer silent
  (Dec 17, 2026: the 8:00 AM pass left no record at all — no note,
  no metering, no log line — and /dispatch kept presenting the
  previous Morning edition as current until a human noticed). The
  scheduler now **records every attempt** in the pattern store
  (`lastAttempt`, with its reason: a Gemini HTTP refusal, the daily
  cap, a timeout, …) instead of discarding the result, cuts off a
  pass that never settles at a 5-minute deadline, and at startup
  **catches up or records a missed slot**: a slot that passed while
  the service was down (a deploy restart spanning 8:00) gets a
  catch-up pass when recent, or a `missed-while-down` record when
  old. The broadcast composer turns a failed attempt into the same
  visible failure a noteless pass gets — /dispatch shows "Morning
  edition did not publish" with the plain-language reason — and the
  notice wording no longer claims an eval ran when it never did.
