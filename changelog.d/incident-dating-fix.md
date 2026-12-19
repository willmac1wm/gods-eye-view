- Fix Daily Dispatch roundup incident dating and weekday verification
  (Dec 17, 2026 Morning edition framed the Sunday Dec 13 Stone Harbor
  83rd Street fire as "Overnight and into Wednesday, December 17",
  misstating both the four-day-old event's age and Thursday's weekday).
  `assembleSummary` now dates and ranks local news, sidecar alerts, and
  scanner calls by event time (`extractNewsEventAt` / `first_seen` /
  `observedAt`) before filtering, labels publish/ingest fallbacks
  explicitly via `timeSource`, excludes events older than 24 hours from
  the fresh roundup set, and supplies deterministic `America/New_York`
  weekday+date anchors on `window` and every roundup item. Both
  `parsePatternNotes` and `composeEdition` now deterministically reject
  any note asserting a weekday that disagrees with the real calendar
  date, and `parsePatternNotes` drops county roundups that frame
  publish-only news items as overnight without event-timed evidence.
