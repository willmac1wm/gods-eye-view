- Repair `/news` article deduplication, headline rendering, and temporal/location
  credibility guards in `sidecar/app/news_writer.py` and `sidecar/app/news_blog.py`:
  - **Dedupe/clustering:** `cluster_items` now merges near-identical rewrites and
    multi-outlet reports of the same event using canonical URLs, place-compatible
    subject-token similarity, and weather-storm family matching, while keeping
    distinct stories (including same-town neighbors) separate. `process_cluster`
    tracks source item `pub_ms` per attached guid, skips unchanged re-polls,
    merges corroborating rewrites into the existing card via
    `news_blog.merge_post_sources`, ensures `sources` reflects every merged
    item in the cluster, and collapses threaded updates on `/news` into one card
    per story.
  - **Headline template:** Removed the glued `<span class="badge">Updated</span>`
    suffix from `/news` card headings in `news_blog._card_html`, and restricted
    `is_update` and the `"UPDATE: "` prefix in `news_writer.process_cluster` to
    genuine updates of previously published stories on the same event.
  - **Date, framing, and dateline-place guards:** Added deterministic validation
    and gate checks (`source_dateline_date`, `find_future_event_past_framing`,
    `find_weekday_date_mismatches`, `infer_dateline_place`, and
    `check_credibility_guards`) rejecting future datelines (e.g. Dec. 24 on
    Dec. 21), future-dated holidays/events framed as already cleared or happened,
    weekday/date mismatches, and county-seat (`CAPE MAY COURT HOUSE`) datelines
    on non-county or single-municipality stories (e.g. Seattle airport ground
    stops).
