# First visits now actually open with the Local conditions panel docked on Alerts

The max-incident watch default (2026-12-10) docked the Local conditions
panel open on Alerts for first-time visitors, but in the real boot it never
fired: the shell sampled the live address bar for a share fragment, and the
share writer — which follows the live view and rewrites the hash with the
app's own state during startup, its suppression engaging only for an
incoming share — had already filled the address bar by the time the
tools-phase check ran. The shell now takes the startup share fact from the
style manager (a share parsed when the page opened, including `/share/<code>`
arrivals) instead of the live hash. A genuine first visit ends with the
panel docked left on Alerts, behind the first-launch chooser until it is
dismissed; stored layouts and share links still win, and phones keep the
sheet closed.
