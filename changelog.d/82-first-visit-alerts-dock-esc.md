# First visits keep the Alerts dock through the welcome card's Escape

The first-visit watch default docks the Local conditions panel open on
Alerts, and since the previous fix the dock itself fires — but a first
visit still ended with the panel closed. Reproduced in a real browser
against the production build: the panel docked, the first-launch card
revealed over it, and the visitor's Escape — the card says "ESC to
dismiss", and its own key handler only claims the key once the card is
fully visible — fell through to the Local shell during the card's
reveal and closed the dock behind it, leaving the card up. The shell's
Escape handler now yields while the first-launch card is shown, so the
key belongs to the card for the whole of its appearance; once the card
is gone, Escape closes the panel as before. Stored layouts and share
links still win, and phones keep the sheet closed.
