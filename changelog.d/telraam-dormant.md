- Telraam traffic counts are wired as a dormant-ready local source:
  it activates when a free Telraam API token is configured on the
  server (TELRAAM_API_KEY) and then reports any in-county segments in
  the local-conditions summary. No map layer — local coverage cannot
  be verified without a token (the API returns 403 keyless and the
  network is Europe-first), and nothing ships empty on a guess.
