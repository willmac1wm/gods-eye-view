- Degraded-source hardening (Dec 10): the SIGMET proxy keeps its last good
  AWC body and serves it stale (with one retry) through an upstream outage
  instead of relaying a 502 that flipped the layer to UNAVAILABLE; Right
  Whale Speed Zones move from the retired coast.noaa.gov service (404) to
  NOAA Fisheries' public ArcGIS Online Seasonal_Management_Areas service;
  /api/military falls over to the adsb.fi mirror of the adsb.lol feed on a
  429/5xx before serving stale, with a 30 s cache; the OpenSky proxy floors
  its cache TTL at 120 s for anonymous snapshots so the small anonymous
  credit budget stretches across the day; the TomTom tile proxy trips a
  one-hour auth circuit on a rejected key (401/403) — reported as
  authFailed on /api/tomtom/status — instead of spending daily budget and
  upstream calls against a dead key.
