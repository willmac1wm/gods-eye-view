- Three top-of-screen fixes on the globe (William's Dec 17, 2026
  screenshot): the load-status pill ("LOAD COMPLETE" and the layer
  loading states) sat at top:74px, centered on the globe-action icon row
  at 76px, and covered the home and north-up buttons. It now rides in
  the bottom slot of the top-center stack at 244px — below the traffic
  and CCTV sync chips, in the stack's own 8px-gap rhythm — still
  centered and visible, never over the icons. A loadingFeedback test
  now pins the stack geometry so the pill cannot drift back onto the
  icon row. The lighthouse + CAPE MAY DISPATCH brand is a link to
  /home, like the brand link on the server-rendered pages: the title
  bar still ignores the pointer, the link opts back in, and the look is
  unchanged. The "NO PLACE LEFT BEHIND" tagline under the brand is
  gone, with its now-dead CSS.
