- Reported Vessels: Cape May Dispatch can now receive a ship report
  (a sighting, an official release, a radio call — any source that
  places a vessel at a place and time) and the map answers with an
  estimate, not a pin: a marker at the estimated centre inside a
  dashed probability circle that grows as the report ages, badged
  REPORTED with its source and report time attached. Built for the
  vessels that never broadcast AIS. Reports enter through the
  sidecar store (`sidecar/app/vessel_reports.py`: loopback POST door
  + file-drop folder), the estimate is computed by
  `server/providers/local/reportedVessels.js`, and the layer is off
  by default. Design: `docs/VESSEL-REPORTS.md`.
- Reported Vessels, area scale: a report may name a sea or strait
  instead of a position — the store's named-area library now covers
  the major world straits, seas and chokepoints (Strait of Hormuz,
  Black Sea, Taiwan Strait, GIUK Gap, …) beside the local waters,
  each with a characteristic radius that honestly covers the named
  area. An area report's circle starts at that radius and grows from
  there; the 100 nm cap governs position reports only, and the 48 h
  lifetime bounds an area circle instead.
