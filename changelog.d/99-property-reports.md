- Property File reports (staged): a light `/property` page (no globe) with
  parcel search and a public-records report per parcel — last sale,
  assessment, lot/building facts, Land Watch land character + 2017–2025
  change, and live FEMA NFHL flood zone + USGS EPQS elevation pulls that
  degrade to honest labels on failure. The local MOD-IV extract carries
  17 fields only: owner name, mailing address, deed book/page, tax billed,
  permits, zoning and living area are labelled as not-in-extract (with
  their official routes), never filled in. Land Watch grid ends at
  74.597°W — parcels east of it get null land fields + the outside-grid
  label. Registry section carries the designed line + standing labels
  only; no registry counts were ever run. Store built by
  `tools/property/build_property_store.py` into
  `sidecar/data/property_store.sqlite`; sidecar endpoints
  `/api/property/search|report|status` proxied like `/api/audio`.
  Print / Save-as-PDF is the download path (print CSS on the page).
  Branding pass: the report now opens with the Cape May Dispatch brand
  band (badge + wordmark + "Coastal Intelligence & Dispatch") and closes
  with a branded footer carrying the report's canonical URL; `/property`
  accepts `?pin=<PAMS_PIN>` deep links, which is the URL the printed
  sheets' QR codes point at.
