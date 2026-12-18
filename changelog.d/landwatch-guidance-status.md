- Report the LandWatch layers (`Land Character 2025` and `Land Change
  2017–2025`) as a nominal guidance status (`status: 'idle'` with
  `statusMessage`) instead of an error when the active map stack cannot host
  draped imagery, so they display the map-source guidance note instead of a
  `DEGRADED` badge while genuine imagery failures still surface as errors.
