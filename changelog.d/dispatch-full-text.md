- Preserve full Daily Dispatch stories without raw evidence-id residue or
  mid-word truncation: `parsePatternNotes` now strips inline evidence-citation
  parentheticals (such as `(alert:firewire-…)`, `(call:0:…)`, `(wx:…)`, and
  bare ids from the note's evidence set) from note descriptions, titles, and
  watch lines before capping and storage while leaving the validated `evidence`
  array untouched, raises the note description storage cap from 600 to 2400
  characters, and truncates at the last word boundary before the cap in both
  `patternReasoning.js` and the `/dispatch` deck teaser in `dailyBroadcast.js`.
