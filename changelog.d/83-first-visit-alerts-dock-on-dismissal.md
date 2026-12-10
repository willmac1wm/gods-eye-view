# First visits dock on Alerts when the welcome card finishes, not during boot

The first-visit watch default still lost the panel on the live site after
two fixes. Reproduced in a real browser against the production build: the
boot-time dock lands seconds in, the first-launch card becomes
interactive much later under load, and one Escape in that gap — before
the card is shown, so neither the card's own key handler nor the shell's
yield for a shown card claims it — closed the panel for good, because
the one-shot boot sample never ran again. The trigger is restructured
instead of re-patched: the Local shell now waits for the launcher itself
to finish. Every way the card closes ends with its element leaving the
document, and the dock applies at that moment, with its conditions (no
stored layout, no share arrival, not a phone) re-read then — so it
survives any ordering of the startup phases, slow loads, and failed
non-critical loads, and anything the visitor arranged meanwhile still
wins. The boot-time dock remains only as the fallback for visits where
no card will appear (a share, the durable "don't show again", a card
dismissed earlier in the same session, an embed), which is also what a
returning visitor who dismissed the card earlier in the session gets.
