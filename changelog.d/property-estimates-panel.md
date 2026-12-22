- Add Stage 3 estimates panel to the Cape Dispatch Property File report
  (`server/providers/local/propertyEstimates.js`,
  `server/providers/local/propertyPage.js`, `sidecar/app/property_report.py`):
  computes Median sale price and Average (mean) sale price side by side
  directly from the same `sections.nearby_sales` comp set shown immediately
  beneath them, prints the plain-English formula with exact comp count and
  radius, omits figures honestly on an empty set and adds a plain small-sample
  caveat for 1–2 sales, extends the "not a valuation / not an appraisal"
  honesty language across the entire panel, and introduces a polite, cached,
  timeout-bounded, injectable third-party AVM adapter layer starting with
  Redfin (shipped as a labeled unavailable row after verifying Redfin's Terms
  of Use and `robots.txt` prohibit automated querying/scraping).
