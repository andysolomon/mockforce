// The claim's states and steps in the words of someone running a CDC consumer against Mockforce on Postgres.
// Words and colors only: what breaks comes from TLC.
const delivered = (v) => v.writes.flatMap((w) => w.events);
const due = (v) => v.owed.set.filter((e) => v.seen.set.includes(e) || v.log.includes(e));
// Due, not received, not queued, and nothing in flight that could still bring it: it will never come.
const dropped = (v) => v.read === 'none' && v.open.set.length === 0 && due(v).some((e) => !delivered(v).includes(e) && !v.backlog.includes(e) && !v.unpublished.set.includes(e));
const twice = (v) => { const d = delivered(v); return new Set(d).size < d.length; };
const backwards = (v) => { const d = delivered(v); return d.some((e, i) => d.some((f, j) => i < j && e !== f && v.rid[e - 1] >= v.rid[f - 1])); };
const settled = (v) => v.phase === 'live' && v.read === 'none' && v.open.set.length === 0 && v.backlog.length === 0 && v.unpublished.set.length === 0;

const stream = (v) => {
  if (twice(v)) return 'Received an event twice';
  if (backwards(v)) return 'Received replay ids out of order';
  if (v.phase === 'idle') return 'Not subscribed yet';
  if (dropped(v)) return settled(v) ? 'Caught up, but an event never came' : 'Waiting, and an event was already dropped';
  if (v.phase === 'marking') return 'Subscribing: LATEST finds where to start';
  return settled(v) ? 'Caught up' : 'Waiting for events';
};

// What the client gets in this step, when that decides where it leads.
const gets = (from, to) => {
  if (twice(to) && !twice(from)) return ', and you get an event you already have';
  if (backwards(to) && !backwards(from)) return ', and you get an event older than one you have';
  return '';
};

const step = (action, from, to) => {
  if (action === 'Insert') return to.waiting.length > from.waiting.length ? 'a record is created, and its INSERT waits for the one before it' : 'a record is created';
  if (action === 'Commit') return 'an INSERT commits';
  if (action === 'Listen') return to.preset === 'LATEST' ? 'you subscribe with LATEST' : 'you subscribe with EARLIEST or CUSTOM';
  if (action === 'Read') return from.phase === 'marking' ? 'Postgres finds the newest replay id' : 'Postgres runs a read';
  if (action === 'Reset') return 'the org is reset';
  const how = gets(from, to);
  if (how) return `${{ Publish: 'a reply comes back', ReadReply: 'a read comes back', Ask: 'you ask for an event' }[action]}${how}`;
  if (action === 'Publish') return from.phase === 'idle' ? 'a reply comes back before the bell is on' : 'a reply comes back and rings the bell';
  if (action === 'ReadReply') return from.phase === 'marking' ? (settled(to) ? 'the newest replay id comes back, and nothing is in flight' : 'the newest replay id comes back') : settled(to) ? 'the last read comes back, and nothing is left to send' : 'a read comes back';
  if (action === 'Ask') return `you ask for ${settled(to) ? 'the last queued event' : 'one more event'}`;
  return action;
};

const group = (v) => ({ 'Not subscribed yet': 'before', 'Subscribing: LATEST finds where to start': 'before', 'Waiting for events': 'waiting', 'Caught up': 'done' })[stream(v)] ?? null;

export const charts = [
  { title: 'One subscriber stream on Postgres', state: stream, step, group, colors: { before: 'tan', waiting: 'yellow', done: 'teal' } },
];
