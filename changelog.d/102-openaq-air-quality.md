- Add regional air quality from OpenAQ (government monitors via AirNow:
  NJ DEP and Delaware DNREC) as the `air-quality-monitors` local source,
  the Air Quality Monitors layer (off by default) and a Local panel card.
  No regulatory monitor sits inside Cape May County — the nearest are
  Millville, NJ (~34 km), Atlantic City, NJ (~43 km), Brigantine, NJ
  (~49 km) and Lewes, DE (~49 km, ozone + SO2, no PM2.5) — so every
  monitor value is labelled regional with its monitor and distance,
  never street-level. The one in-county entry, a low-cost sensor at
  Cape May Court House Hospital (~7.6 km, PM2.5/PM1), is shown labelled
  as a sensor, not a monitor. Locations are fetched as tiled radius
  queries (OpenAQ v3 caps `radius` at 25,000 m). The source needs a free
  `OPENAQ_API_KEY` (server env only); without one it reports
  not-configured and shows nothing. William's key and the coverage
  above were verified live on 2026-12-14 (authenticated 200, keyless
  401). (Cooper, #102)
