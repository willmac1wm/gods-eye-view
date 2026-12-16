- The Daily Broadcast is now **The Daily Dispatch** (William's naming,
  Dec 16, 2026): the newspaper page's title and masthead, the home
  page's nav label and copy, and the property page's nav all carry the
  new name, and the page is served at **/dispatch** as well as the
  original /broadcast (which keeps working). Internal module names and
  the GEV_BROADCAST_* settings are unchanged.
- The pattern pass now matches news to when the event happened, not
  just when the story was published: a localNews item whose own text
  names the event's date ("December 16", "Dec. 16", "on Wednesday",
  optionally "at 3:45 p.m.") gains a deterministic `eventAt`, resolved
  in America/New_York against the publication time. No date in the
  text, no eventAt — never guessed. The county-roundup instructions
  tell the writer to state the event's date and time when eventAt is
  present.
