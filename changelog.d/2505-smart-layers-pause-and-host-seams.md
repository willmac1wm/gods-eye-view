- Hand-port upstream PR #2505: import `src/smartLayers/` (`policy.js`,
  `controller.js`, `coverage.js`, `preference.js`) and `src/app/smartLayersPause.js`
  with injectable host policy hooks, Spotlight pause/resume seam, and empty
  share-link wake; wire optional Smart Layers activation into `src/app/tools.js`;
  drop idle Street Traffic render demand while street detail is cross-faded
  invisible; and expose thin host seams across `constructCatalog.js`,
  `layers/traffic/*`, `data/pickRegistry.js`, and `data/cctvCards.js`
  (upstream bilawalsidhu/gods-eye-view#2505).
