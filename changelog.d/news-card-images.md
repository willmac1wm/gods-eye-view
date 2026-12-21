- Fix broken `/news` and `/news/{slug}` card images where app map deep-links
  (`https://capemaydispatch.com/#v=2&lat=...&lon=...&alt=3000`) were placed in
  `<img src>`. `sidecar/app/news_blog.py` now gates `<img>` rendering strictly
  to `http(s)` image file URLs (`is_image_url`), renders map visuals (both
  existing rows stored in `lead_image_url` and new rows stored in
  `lead_image_source_url`) as styled non-image map-link blocks carrying the
  caption text, and omits the visual element entirely for non-image URLs or
  stories with no visual. `sidecar/app/news_writer.py` stops writing map
  deep-links into `lead_image_url` on new posts and replaces photo alt text with
  a map caption when `own_photo` or rejected graphics fall back to a map.
