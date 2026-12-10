- First visit: ESC pressed the moment the first-launch card appears now
  dismisses it — and the Alerts dock lands — instead of falling through
  the reveal window. The card publishes "shown" one animation frame
  before "visible", and its keyboard handler required "visible", so an
  early ESC (the card already reads "ESC to dismiss") was claimed by
  nobody, the card stayed up, and the dock waiting on its removal never
  fired. The launcher now owns ESC from first layout, under the same
  not-covered / no-exclusive-surface guards as when fully visible.
