- Unify street traffic vehicle bounding boxes with the satellite/aircraft
  corner-reticle aesthetic: whisper-thin hairline rectangles anchored under
  strong L-corners with subtle additive corner luminance, zero dark `#05080C`
  casing, strict `free -> slow -> jam` draw order across presets, heading-
  invariant `1.32:1` landscape proportions locked 1:1 to moving dots, a
  600–2,400 m AGL opacity floor, and halved 160 ms camera fetch debounce.
  Add boosted monotonic log-altitude box budgets (`VIEW_SCALE_BOX_BUDGETS` /
  `boxBudgetFor`) and an isolated zero-allocation viewport-clipped aircraft
  exclusion buffer so unselected vessel labels yield immediately to aircraft
  including viewport-entry aircraft between solves (ported from upstream
  bilawalsidhu/gods-eye-view#2507).
