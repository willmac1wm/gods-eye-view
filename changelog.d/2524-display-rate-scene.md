- The map draws at the Display frame rate cap whenever it draws continuously:
  a moving layer's pace no longer caps the frame rate of the whole map. Added
  `src/renderPace.js` and per-owner update-frame gating in
  `src/renderGovernor.js`, gated layer update passes and route flow clocks to
  their owner's update frames, and updated Wind CPU particle paints to keep an
  even beat at the display frame rate (ported from upstream #2524).
