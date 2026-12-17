- Public feedback & votes board at `/feedback`: anyone can submit an idea,
  bug report or problem with no account and no personal data collected, and
  nothing appears publicly until an operator approves it with
  `scripts/feedback-review.mjs`. Approved ideas take +1 votes deduplicated
  by an anonymous hash only (no IPs or tokens stored), and shipped ideas
  are shown in their own section so voters see requests turn into features
  (willmac1wm, #95).
