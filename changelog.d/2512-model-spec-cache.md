- Cache civil and military aircraft model specs and their `${url}@${scale}`
  identity keys through map entries and nested maps instead of rebuilding
  specs and template strings on every lookup. Repeated asks across Flights,
  Military, and Local ADS-B now allocate under 1 B per lookup, and non-string
  or Symbol class inputs no longer throw (ported from upstream
  bilawalsidhu/gods-eye-view#2512).
