- Add two LandWatch layers for Cape May County, both off by default and
  absent from the first-run watch view: Land Character 2025, a 10-class
  land-character classification from 2025 Google AlphaEarth satellite
  embeddings (satellite-derived, not a survey or zoning map), and Land
  Change 2017–2025, per-pixel embedding change with the caveat that the
  2024→2025 step is inflated about 6× by Google's v2.1 model change.
  Both are static PNG overlays rendered locally from the county window
  pulled Dec 10, 2026 (tools/landwatch/render_overlays.py); the grid ends
  just west of Ocean City's north end. Share-link tokens `1t`
  (land-change) and `1u` (land-character) (willmac1wm, #103).
