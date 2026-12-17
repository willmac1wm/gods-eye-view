# Feedback & votes board

`/feedback` is Cape May Dispatch's public feedback board, modeled on the
board at military-aircraft-tracker.com/feedback:

- Anyone can submit an **idea**, a **bug report**, or a **problem** — no
  account, no name, no contact field. The form deliberately collects no
  personal data.
- **Nothing is public until a person approves it.** Submissions land in a
  private store with status `pending-review` and are not served on the
  page or by `GET /api/feedback` until approved.
- Approved ideas show a vote count and a **+1** button. Voting needs no
  account: the server sets one anonymous random cookie
  (`gev_fb_voter`, HttpOnly) and stores only the **SHA-256 hash** of its
  value against the idea. One hash, one vote per idea — a repeat vote is
  a no-op. No IP addresses or raw tokens are stored.
- Ideas an operator marks **shipped** move to their own section of the
  board, so voters can see requests turning into features.

## Where the data lives

One JSON file on the serving host, in the private, git-ignored data area
(the directory is never web-served):

```
.gev-data/feedback/feedback.json
{ "ideas": [...], "votes": { "<ideaId>": ["<sha256 hash>", ...] } }
```

An idea's vote count is the length of its hash array, so the count can
never drift from the dedup record. On first use the store is created with
the seed list from `server/providers/local/feedback.js` (`SEED_IDEAS`),
so the board is never empty on day one.

Idea statuses: `pending-review` and `rejected` are private; `open`,
`planned`, and `shipped` are public.

## Reviewing submissions (operator)

Run the review script **on the host that serves the site** (Legion), in
the app folder, so it edits the same store the server reads:

```bash
node scripts/feedback-review.mjs list            # pending first, then the rest
node scripts/feedback-review.mjs approve <id>    # pending -> open (goes public)
node scripts/feedback-review.mjs plan <id>       # open -> planned
node scripts/feedback-review.mjs ship <id>       # open/planned -> shipped
node scripts/feedback-review.mjs reopen <id>     # planned/shipped -> open
node scripts/feedback-review.mjs reject <id>     # any -> rejected (stays private)
```

Set `GEV_FEEDBACK_FILE` to point the script at a different store file
(used by tests and staging).

## Limits and safety

- Submissions: rate-limited per connection (5/hour, 100/hour global),
  body capped at 64 KB, title ≤ 140 chars, details ≤ 2000 chars, text
  sanitized like community reports.
- Votes: rate-limited per connection (60/hour, 5000/hour global).
- The board page is server-rendered with no inline scripts and no
  third-party trackers, like the other standing pages (`/privacy`,
  `/support`, `/submit`).
- Spam that passes the rate limit still cannot appear publicly: review
  is the gate.
