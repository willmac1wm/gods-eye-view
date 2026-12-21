- Update the Field Guide (`/guide`) Fleet Tracker (`fleet-tracker`) card and
  its regression assertions in `server/providers/local/legalPages.test.mjs` to
  match post-#144 live behavior: clicking a region circle selects that ship
  with a centroid card (yielding to foreground AIS vessel cards), stacked or
  overlapping clicks list and cycle through every ship under the click point,
  and the Data Layers panel ship list is live and flies to frame the chosen
  ship's region circle.
