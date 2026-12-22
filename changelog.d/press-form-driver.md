- Add Stage 1 Cape May County PRESS server-side ASP.NET WebForms driver
  (`sidecar/app/press_driver.py`) with injectable HTTP transport, polite
  per-parcel pacing, atomic disk caching under `sidecar/data/press_cache/`,
  explicit per-field `{value, available}` reporting, and honest failure
  envelopes (`unavailable`, `not_found`, `invalid_pin`), and wire cache-first
  PRESS enrichment into `property_report.report()` with offline fixture tests
  in `sidecar/tests/test_press_driver_offline.py`.
