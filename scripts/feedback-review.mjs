#!/usr/bin/env node
/**
 * Operator review for the public feedback board (docs/FEEDBACK.md).
 *
 * Nothing submitted to /feedback is public until a person runs one of
 * these commands against the server's private store
 * (`.gev-data/feedback/feedback.json`; override with GEV_FEEDBACK_FILE).
 *
 *   node scripts/feedback-review.mjs list            pending first, then public
 *   node scripts/feedback-review.mjs approve <id>    pending -> open (public)
 *   node scripts/feedback-review.mjs plan <id>       open -> planned
 *   node scripts/feedback-review.mjs ship <id>       open/planned -> shipped
 *   node scripts/feedback-review.mjs reopen <id>      planned/shipped -> open
 *   node scripts/feedback-review.mjs reject <id>     any -> rejected (private)
 *
 * Run it on the host that serves the site (Legion), in the app folder, so
 * it edits the same store file the server reads.
 */
import path from 'node:path';
import {
  FEEDBACK_FILE,
  createFeedbackStore,
} from '../server/providers/local/feedback.js';

const file = process.env.GEV_FEEDBACK_FILE
  ? path.resolve(process.env.GEV_FEEDBACK_FILE)
  : FEEDBACK_FILE;
const store = createFeedbackStore({ file });

const [command, id] = process.argv.slice(2);

const TRANSITIONS = {
  approve: 'open',
  plan: 'planned',
  ship: 'shipped',
  reopen: 'open',
  reject: 'rejected',
};

if (command === 'list' || !command) {
  const all = store.listAll();
  const order = ['pending-review', 'open', 'planned', 'shipped', 'rejected'];
  const sorted = [...all].sort(
    (a, b) => order.indexOf(a.status) - order.indexOf(b.status),
  );
  for (const idea of sorted) {
    console.log(
      `${idea.status.padEnd(14)} ${idea.id}  [${idea.type}] ${idea.title}`,
    );
  }
  console.log(`\n${all.length} idea(s) in ${file}`);
} else if (TRANSITIONS[command] && id) {
  const idea = store.setStatus(id, TRANSITIONS[command]);
  if (!idea) {
    console.error(`No idea with id ${id}`);
    process.exit(1);
  }
  console.log(`${idea.id}: now ${idea.status} — ${idea.title}`);
} else {
  console.error(
    'Usage: feedback-review.mjs list | approve|plan|ship|reopen|reject <id>',
  );
  process.exit(1);
}
