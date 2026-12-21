- Add Stage 2 $4.99 paywall for Cape Dispatch Property File County PRESS
  enrichment (`server/providers/local/propertyPaywall.js`,
  `server/providers/local/propertyPage.js`): server-side withholding of locked
  enrichment values in both `/property?pin=...` SSR HTML and
  `/api/property/report` JSON (blurred static placeholders only for fields
  returned by PRESS; absent fields stay honestly marked unavailable; parcels
  without PRESS enrichment show the Stage 1 unavailable line with no blur or
  unlock offer), direct Stripe Checkout REST API integration ($4.99 one-time
  payment, no account/email gate, no `stripe` npm dependency), server-side
  Checkout Session verification issuing an HMAC-SHA256 signed HttpOnly cookie
  (`gev_property_unlock`) scoped to unlocked PIN(s), and honest degradation
  when `STRIPE_SECRET_KEY` or `GEV_PROPERTY_UNLOCK_SECRET` is unconfigured.
