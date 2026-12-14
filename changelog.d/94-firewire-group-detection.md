- Fire Wire group detection + reporting: a read-only poller
  (`tools/firewire_poller`) reads the Cape May County Fire Wire
  group through William's linked account, parses posts + comments
  with the extended `dispatch_parse` grammar (full town names,
  alarm levels, fireboat/mutual-aid requests, comment-update
  signals, major-incident classification), and feeds
  `/api/firewire/*` in the sidecar; incidents fold into
  `news_alerts` with per-post attribution, block-level public
  locations, and link-only media. Major incidents also get a
  factual DRAFT report file for William's approval — never
  published automatically. Design: `docs/FIREWIRE-GROUP.md`.
