- Property File data correctness (Dec 15 investigation): nominal sales
  are no longer rendered as market prices — a recorded last-sale price
  of $100 or less now flags the sale as a nominal (non-market) transfer
  with an explanatory note regardless of MOD-IV sales code, and the
  report's Last sale tile reads "Nominal transfer" instead of a bare
  $0/$1 headline (15,315 parcels in the store carried a $0/$1 price
  with no caveat; the 2500 RT 9 parcel was one). Flood zones are now
  served stored-first: the store builder bakes each parcel's FEMA
  NFHL zone in at build time from a local S_FLD_HAZ_AR extract
  (`--nfhl-geojson`, point-in-polygon at the parcel centroid), the
  live NFHL point query remains as fallback, and overlapping NFHL
  polygons resolve to the most severe zone in both paths instead of
  first-row order — a report no longer depends on a live call to
  hazards.fema.gov succeeding at request time. The wrong owner/sale
  record shown on Dec 15 (prior owner's name, 2019-08-28 same-name
  transfer) came from the pre-#99 production property app, retired by
  the #99 deploy; this pipeline carries no owner name in its MOD-IV
  extract and labels it, per the honesty register.
