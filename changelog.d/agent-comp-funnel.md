- Add Stage 4 Local Agent Comp lead funnel for the Cape Dispatch Property File
  (`server/providers/local/agentCompPage.js`,
  `server/providers/local/intake.js`,
  `server/providers/local/propertyPage.js`,
  `server/providers/local/index.js`): adds the `agent-comp` intake service and
  `/agent-comp` funnel page linked from a new Property File report CTA ("Want a
  local agent's own comp for this property?") carrying only the public property
  address and PAMS PIN; requires the visitor's own name, email, phone, and
  explicit call consent before storing durable-first and pinging `#intake` (no
  outbound-to-agent forwarding); and performs the PRESS owner-of-record check
  strictly server-side with a deterministic token normalizer that records only
  the `owner_match` flag (`true`, `false`, or `"unknown"`) and never displays,
  echoes, stores, notifies, or logs the owner's name or enrichment values.
