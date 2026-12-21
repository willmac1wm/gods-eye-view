- Evolve the `/home` landing page with a light live-map hero panel (client-side
  open-incident count from `/api/firewire/incidents` with graceful fallback and
  prominent live-map CTA), keep the AM/PM Daily Dispatch cards and member
  sign-in slot, and add summaries linking to all five county services. Add four
  standalone dark-brand light service pages (`/property-report`,
  `/contractor-request`, `/property-management`, and `/emergency-preparedness`,
  the latter rendering active Code Blue / warming-center notices only when
  present in server-side alert/news feeds) backed by a shared `/intake` spine
  with durable-write-first private storage under `.gev-data/intake/`,
  inert-by-default Slack/email notification, best-effort sidecar parcel
  enrichment, honeypot and rate-limit spam defenses, and optional photo uploads.
