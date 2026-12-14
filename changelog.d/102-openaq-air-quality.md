- Add regional air quality from OpenAQ (government monitors via AirNow:
  NJ DEP and Delaware DNREC) as the `air-quality-monitors` local source,
  the Air Quality Monitors layer (off by default) and a Local panel card.
  No monitor sits inside Cape May County — the nearest are Millville, NJ
  (~34 km), Atlantic City, NJ (~43 km) and Lewes, DE (~46 km) — so every
  value is labelled regional with its monitor and distance, never
  street-level. The source needs a free `OPENAQ_API_KEY` (server env
  only); without one it reports not-configured and shows nothing, so live
  data waits on the key. (Cooper, #102)
