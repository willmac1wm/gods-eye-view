- The Daily Dispatch no longer swallows a failed edition silently
  (Dec 16, 2026: the 8:00 PM pattern pass completed, stored 0 notes,
  and /dispatch kept presenting the Morning edition as current). Two
  fixes: the pattern pass now **keeps its note drop reasons** — the
  per-note rejection reasons (uncited evidence, unusable confidence,
  …) are persisted in the pass record (`lastPass.dropped`, capped)
  and appended to the pass log line, so a zero-note pass explains
  itself; and the broadcast composer **records a visible failure**
  when a pass produces no edition — the editions store gains a
  capped `failures` list ({passAt, kind, reason, recordedAt}, the
  reason drawn from the pass record) while still marking the pass
  composed, and /dispatch renders a plain notice ("Evening edition
  did not publish", with the reason) above the previous edition
  whenever the latest failure is newer than the latest edition.
