// The claim's states and steps in the words of someone running a CDC consumer against Mockforce.
// Words and colors only: what breaks comes from TLC.
const delivered = (v) => v.writes.flatMap((w) => w.events);
const due = (v) => [...v.late.set, ...(['EARLIEST', 'CUSTOM'].includes(v.preset) ? v.history : [])];
const missing = (v) => due(v).filter((e) => !delivered(v).includes(e));

const stream = (v) => {
  const d = delivered(v);
  if (new Set(d).size < d.length) return 'Received an event twice';
  if (d.some((e, i) => d.some((f, j) => i < j && e !== f && v.rid[e - 1] >= v.rid[f - 1]))) return 'Received replay ids out of order';
  if (!v.live) return 'Not subscribed yet';
  const dropped = missing(v).some((e) => !v.backlog.includes(e));
  if (v.backlog.length > 0) return dropped ? 'Waiting, and an event was already dropped' : 'Events waiting for your next request';
  return dropped ? 'Caught up, but an event never came' : 'Caught up';
};

const step = (action, from, to) => {
  if (action === 'Write') return !from.live ? 'a record is created' : to.backlog.length > from.backlog.length || to.writes.length > from.writes.length ? 'a record is created and its event queued' : 'a record is created, and its event dropped';
  if (action === 'Listen') return `you subscribe with ${to.preset}${to.backlog.length > 0 ? ', and the history is longer than your request' : ''}`;
  if (action === 'Ask') return to.backlog.length > 0 ? 'you ask for one more event, and more are queued' : 'you ask for the last queued event';
  return { Reset: 'the org is reset' }[action] ?? action;
};

const group = (v) => ({ 'Not subscribed yet': 'before', 'Events waiting for your next request': 'waiting', 'Caught up': 'done' })[stream(v)] ?? null;

export const charts = [
  { title: 'One subscriber stream', state: stream, step, group, colors: { before: 'tan', waiting: 'yellow', done: 'teal' } },
];
