/**
 * The Inspector: one self-contained page at `GET /_inspector` for looking
 * inside a running Mockforce. No external assets, no framework, works
 * offline. All data reaches the DOM through `textContent`/attributes, never
 * `innerHTML`, so record values cannot inject markup.
 *
 * It only talks to the admin control plane (`/admin/orgs/...`):
 *   orgs, summary, records/:sobject, bulk, events, webhooks,
 *   webhooks/deliveries, faults, requests, settings (GET/PATCH), reset.
 *
 * Keep this file free of `${` and backticks inside the page source: the page
 * is a single template literal.
 */

/** Sent with the page. Inline style/script only; fetches stay same-origin. */
export const INSPECTOR_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

export function inspectorHtml(appName: string): string {
  return PAGE.replace('__APP_NAME__', escapeText(appName))
}

function escapeText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inspector · __APP_NAME__</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f5f2; --panel: #ffffff; --line: #e2dfd8; --text: #1e1d1a; --muted: #6f6a61;
  --accent: #2b5fd9; --accent-bg: #e8eefc; --ok: #1f7a4d; --warn: #9a6200; --err: #b3261e; --row: #faf9f6;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131312; --panel: #1b1b19; --line: #2e2d2a; --text: #ecebe6; --muted: #9a958b;
    --accent: #8fb0ff; --accent-bg: #1f2a44; --ok: #5cc48d; --warn: #e0a640; --err: #ff8a80; --row: #181816;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { font: 13px/1.4 ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--text); display: flex; flex-direction: column; }
header { display: flex; align-items: center; gap: 12px; padding: 8px 14px; border-bottom: 1px solid var(--line); background: var(--panel); }
header h1 { font-size: 14px; font-weight: 600; margin: 0; }
header .grow { flex: 1; }
header a { color: var(--muted); text-decoration: none; }
header a:hover { color: var(--text); }
select, input, button { font: inherit; color: inherit; }
select, input[type=text], input[type=number] { background: var(--bg); border: 1px solid var(--line); border-radius: 4px; padding: 3px 6px; }
button { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 3px 10px; cursor: pointer; }
button:hover { border-color: var(--muted); }
button.danger { color: var(--err); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.summary { display: flex; flex-wrap: wrap; gap: 18px; padding: 8px 14px; border-bottom: 1px solid var(--line); color: var(--muted); }
.summary b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; }
nav { display: flex; gap: 2px; padding: 0 10px; border-bottom: 1px solid var(--line); background: var(--panel); }
nav button { border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; padding: 7px 10px; color: var(--muted); }
nav button[aria-selected=true] { color: var(--text); border-bottom-color: var(--accent); }
nav .spacer { flex: 1; }
nav label { display: flex; align-items: center; gap: 4px; color: var(--muted); }
main { flex: 1; min-height: 0; display: flex; }
.content { flex: 1; min-width: 0; overflow: auto; padding: 10px 14px 40px; }
.side { width: 220px; flex: none; overflow: auto; border-right: 1px solid var(--line); padding: 6px 0; background: var(--panel); }
.side button { display: flex; width: 100%; justify-content: space-between; gap: 8px; border: 0; border-radius: 0; background: none; padding: 4px 12px; text-align: left; }
.side button:hover { background: var(--row); }
.side button[aria-current=true] { background: var(--accent-bg); color: var(--accent); }
.side .count { color: var(--muted); font-variant-numeric: tabular-nums; }
.toolbar { display: flex; align-items: center; gap: 10px; margin: 0 0 8px; color: var(--muted); }
h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 16px 0 6px; font-weight: 600; }
h2:first-child { margin-top: 0; }
table { border-collapse: collapse; width: 100%; background: var(--panel); border: 1px solid var(--line); }
th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid var(--line); white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis; vertical-align: top; }
th { position: sticky; top: -10px; background: var(--panel); font-weight: 600; color: var(--muted); font-size: 12px; }
td { font-family: var(--mono); font-size: 12px; }
tbody tr { cursor: pointer; }
tbody tr:hover { background: var(--row); }
tbody tr.selected { background: var(--accent-bg); }
.empty { color: var(--muted); padding: 14px 0; }
.s2 { color: var(--ok); } .s3 { color: var(--muted); } .s4 { color: var(--warn); } .s5 { color: var(--err); }
.deleted { text-decoration: line-through; color: var(--muted); }
aside { width: 44%; max-width: 640px; flex: none; border-left: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
aside[hidden] { display: none; }
aside .head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--line); }
aside .head strong { flex: 1; font-family: var(--mono); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
aside pre { margin: 0; padding: 10px 12px; overflow: auto; flex: 1; font: 12px/1.45 var(--mono); white-space: pre-wrap; word-break: break-word; }
form.settings { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; align-items: center; max-width: 560px; }
form.settings .hint { grid-column: 2; color: var(--muted); margin-top: -6px; font-size: 12px; }
footer { padding: 4px 14px; border-top: 1px solid var(--line); color: var(--muted); font-family: var(--mono); font-size: 11px; background: var(--panel); min-height: 22px; }
footer.error { color: var(--err); }
</style>
</head>
<body>
<header>
  <h1>Mockforce Inspector</h1>
  <label>Org <select id="org" aria-label="Org"></select></label>
  <button id="refresh" type="button" title="Reload this tab (r)">Refresh</button>
  <button id="reset" type="button" class="danger" title="Delete all records, jobs and events in this org">Reset org</button>
  <span class="grow"></span>
  <a href="/">Status</a>
  <a href="/metrics">Metrics</a>
</header>
<div class="summary" id="summary"></div>
<nav role="tablist" id="tabs">
  <button role="tab" data-tab="records">Records</button>
  <button role="tab" data-tab="bulk">Bulk jobs</button>
  <button role="tab" data-tab="events">Events</button>
  <button role="tab" data-tab="webhooks">Webhooks</button>
  <button role="tab" data-tab="faults">Faults</button>
  <button role="tab" data-tab="requests">Requests</button>
  <button role="tab" data-tab="settings">Settings</button>
  <span class="spacer"></span>
  <label title="Re-fetch Events and Requests every 2 seconds"><input type="checkbox" id="live" checked> Live tail</label>
</nav>
<main>
  <div class="side" id="side" hidden></div>
  <div class="content" id="content"></div>
  <aside id="drawer" hidden>
    <div class="head"><strong id="drawer-title"></strong><button id="drawer-copy" type="button">Copy</button><button id="drawer-close" type="button" title="Close (Esc)">Close</button></div>
    <pre id="drawer-body"></pre>
  </aside>
</main>
<footer id="status"></footer>
<noscript>The Inspector needs JavaScript.</noscript>
<script>
(() => {
  'use strict';
  const TABS = ['records', 'bulk', 'events', 'webhooks', 'faults', 'requests', 'settings'];
  const LIVE_TABS = new Set(['events', 'requests']);
  const SYSTEM_FIELDS = new Set(['Id', 'attributes', 'CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById', 'SystemModstamp', 'OwnerId', 'IsDeleted']);
  const BOOLEAN_SETTINGS = [
    ['requireAuth', 'Require auth', 'Reject API calls without a valid Bearer token.'],
    ['enforceReferentialIntegrity', 'Referential integrity', 'Lookups must point at existing records.'],
    ['enforcePicklists', 'Enforce picklists', 'Restricted picklists reject unknown values.'],
    ['enforceCalloutSecurity', 'Callout security', 'Apex REST / callouts check named credentials.'],
    ['cdcBitmapChangedFields', 'CDC bitmap changedFields', 'Emit changedFields as Salesforce bitmaps instead of names.'],
  ];
  const NUMBER_SETTINGS = [
    ['bulkDelayMs', 'Bulk delay (ms)', 'Simulated processing delay for Bulk API 2.0 jobs.'],
    ['tokenTtlSeconds', 'Token TTL (s)', 'Access-token lifetime.'],
  ];

  const state = { org: '', tab: 'records', sobject: '', summary: null, timer: 0, selectedRow: null, loading: 0 };
  const $ = (id) => document.getElementById(id);

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'class') node.className = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of children || []) {
      if (child === undefined || child === null) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function setStatus(text, isError) {
    const footer = $('status');
    footer.textContent = text;
    footer.className = isError ? 'error' : '';
  }

  async function api(path, init) {
    const url = '/admin/orgs' + (path === '' ? '' : '/' + encodeURIComponent(state.org) + path);
    const options = Object.assign({ headers: { accept: 'application/json' } }, init || {});
    if (options.body !== undefined) options.headers = Object.assign({ 'content-type': 'application/json' }, options.headers);
    const method = options.method || 'GET';
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      setStatus(method + ' ' + url + ' failed: ' + (error && error.message ? error.message : String(error)), true);
      return { ok: false, status: 0, body: undefined };
    }
    let body;
    const text = await response.text();
    try { body = text === '' ? undefined : JSON.parse(text); } catch { body = text; }
    if (!response.ok) {
      const detail = body && typeof body === 'object' && body.error ? ': ' + String(body.error) : '';
      setStatus(method + ' ' + url + ' -> ' + response.status + detail, true);
    } else {
      setStatus(method + ' ' + url + ' -> ' + response.status + ' at ' + new Date().toLocaleTimeString(), false);
    }
    return { ok: response.ok, status: response.status, body };
  }

  function list(value, key) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value[key])) return value[key];
    return [];
  }

  function countOf(value) {
    if (typeof value === 'number') return String(value);
    if (Array.isArray(value)) return String(value.length);
    if (value && typeof value === 'object') {
      if (typeof value.total === 'number') return String(value.total);
      if (typeof value.count === 'number') return String(value.count);
      if (typeof value.used === 'number') return typeof value.max === 'number' ? value.used + ' / ' + value.max : String(value.used);
      return Object.keys(value).map((k) => k + ' ' + countOf(value[k])).join(', ');
    }
    return value === undefined || value === null ? '-' : String(value);
  }

  function fmt(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    const json = JSON.stringify(value);
    return json.length > 160 ? json.slice(0, 157) + '...' : json;
  }

  function pick(rows, preferred, max) {
    const present = new Set();
    for (const row of rows.slice(0, 50)) for (const key of Object.keys(row || {})) present.add(key);
    const columns = preferred.filter((key) => present.has(key));
    for (const key of present) {
      if (columns.length >= max) break;
      if (!columns.includes(key)) columns.push(key);
    }
    return columns.slice(0, max).map((key) => ({ key, label: key }));
  }

  function statusClass(code) {
    const n = Number(code);
    return n >= 200 && n < 600 ? 's' + String(Math.floor(n / 100)) : '';
  }

  function table(rows, columns, options) {
    const opts = options || {};
    if (rows.length === 0) return el('div', { class: 'empty', text: opts.empty || 'Nothing here yet.' });
    const head = el('tr', null, columns.map((c) => el('th', { text: c.label, title: c.key })));
    const body = el('tbody');
    for (const row of rows) {
      const cells = columns.map((c) => {
        const raw = c.value ? c.value(row) : row[c.key];
        const text = fmt(raw);
        return el('td', { text, title: text.length > 40 ? text : undefined, class: c.cls ? c.cls(row) : undefined });
      });
      const tr = el('tr', { class: opts.rowClass ? opts.rowClass(row) : undefined }, cells);
      tr.addEventListener('click', () => {
        for (const other of body.querySelectorAll('tr.selected')) other.classList.remove('selected');
        tr.classList.add('selected');
        openDrawer(opts.title ? opts.title(row) : 'Row', row);
      });
      body.append(tr);
    }
    return el('table', null, [el('thead', null, [head]), body]);
  }

  function openDrawer(title, value) {
    $('drawer-title').textContent = title;
    $('drawer-body').textContent = JSON.stringify(value, null, 2);
    $('drawer').hidden = false;
  }

  function closeDrawer() {
    $('drawer').hidden = true;
  }

  function heading(text, extra) {
    return el('h2', null, [text, extra ? ' ' : null, extra ? el('span', { text: extra, style: 'text-transform:none;letter-spacing:0;font-weight:400' }) : null]);
  }

  function renderSummary() {
    const box = $('summary');
    box.replaceChildren();
    const s = state.summary;
    if (!s) return;
    const objects = Array.isArray(s.objects) ? s.objects : [];
    const records = objects.reduce((sum, o) => sum + (Number(o.count) || 0), 0);
    const items = [
      ['API calls', countOf(s.apiUsage)],
      ['Objects', String(objects.length)],
      ['Records', String(records)],
      ['Bulk ingest', countOf(s.bulkIngestJobs)],
      ['Bulk query', countOf(s.bulkQueryJobs)],
      ['Events', countOf(s.events)],
      ['Webhooks', countOf(s.webhooks)],
      ['Deliveries', countOf(s.deliveries)],
      ['Faults', countOf(s.faults)],
    ];
    for (const [label, value] of items) box.append(el('span', null, [label + ' ', el('b', { text: value })]));
  }

  async function loadSummary() {
    const result = await api('/summary');
    state.summary = result.ok && result.body ? result.body : null;
    renderSummary();
    return state.summary;
  }

  function renderSide() {
    const side = $('side');
    side.hidden = state.tab !== 'records';
    side.replaceChildren();
    if (side.hidden) return;
    const objects = state.summary && Array.isArray(state.summary.objects) ? state.summary.objects.slice() : [];
    objects.sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0) || String(a.name).localeCompare(String(b.name)));
    if (objects.length === 0) {
      side.append(el('div', { class: 'empty', style: 'padding:8px 12px', text: 'No objects.' }));
      return;
    }
    for (const o of objects) {
      side.append(el('button', {
        type: 'button',
        title: o.label ? String(o.label) : String(o.name),
        'aria-current': o.name === state.sobject ? 'true' : 'false',
        onclick: () => { state.sobject = String(o.name); saveHash(); render(); },
      }, [el('span', { text: String(o.name) }), el('span', { class: 'count', text: String(o.count ?? '') })]));
    }
  }

  async function renderRecords(content) {
    if (!state.sobject) {
      const objects = state.summary && Array.isArray(state.summary.objects) ? state.summary.objects : [];
      const first = objects.find((o) => Number(o.count) > 0) || objects[0];
      if (!first) { content.append(el('div', { class: 'empty', text: 'This org has no objects yet. Load metadata with: pnpm mockforce load force-app' })); return; }
      state.sobject = String(first.name);
      saveHash();
      renderSide();
    }
    const result = await api('/records/' + encodeURIComponent(state.sobject) + '?limit=200');
    const records = list(result.body, 'records');
    const filter = el('input', { type: 'text', placeholder: 'Filter rows', 'aria-label': 'Filter rows' });
    const holder = el('div');
    const fieldSet = new Set();
    for (const r of records.slice(0, 50)) for (const k of Object.keys(r.data || {})) if (!SYSTEM_FIELDS.has(k)) fieldSet.add(k);
    const fields = [...fieldSet].sort((a, b) => (a === 'Name' ? -1 : b === 'Name' ? 1 : a.localeCompare(b))).slice(0, 7);
    const columns = [{ key: 'id', label: 'Id' }]
      .concat(fields.map((f) => ({ key: f, label: f, value: (r) => (r.data || {})[f] })))
      .concat([{ key: 'updatedAt', label: 'Updated' }]);
    const draw = () => {
      const needle = filter.value.trim().toLowerCase();
      const rows = needle === '' ? records : records.filter((r) => JSON.stringify(r).toLowerCase().includes(needle));
      holder.replaceChildren(table(rows, columns, {
        title: (r) => state.sobject + ' ' + r.id,
        rowClass: (r) => (r.isDeleted ? 'deleted' : undefined),
        empty: result.ok ? 'No ' + state.sobject + ' records.' : 'Could not load records (HTTP ' + result.status + ').',
      }));
    };
    filter.addEventListener('input', draw);
    content.append(el('div', { class: 'toolbar' }, [el('strong', { text: state.sobject, style: 'color:var(--text)' }), records.length + ' shown (max 200)', filter]));
    content.append(holder);
    draw();
  }

  async function renderBulk(content) {
    const result = await api('/bulk');
    const body = result.body || {};
    const preferred = ['id', 'object', 'operation', 'state', 'numberRecordsProcessed', 'numberRecordsFailed', 'externalIdFieldName', 'createdDate', 'createdAt', 'systemModstamp'];
    const ingest = list(body.ingest, 'jobs');
    const query = list(body.query, 'jobs');
    content.append(heading('Ingest jobs', String(ingest.length)));
    content.append(table(ingest, pick(ingest, preferred, 9), { title: (j) => 'Ingest job ' + (j.id || ''), empty: 'No ingest jobs.' }));
    content.append(heading('Query jobs', String(query.length)));
    content.append(table(query, pick(query, ['id', 'operation', 'query', 'state', 'numberRecordsProcessed', 'createdDate', 'createdAt'], 8), { title: (j) => 'Query job ' + (j.id || ''), empty: 'No query jobs.' }));
  }

  async function renderEvents(content) {
    const result = await api('/events?limit=100');
    const events = list(result.body, 'events').slice().reverse();
    const columns = pick(events, ['replayId', 'topic', 'eventType', 'createdDate', 'createdAt', 'publishedAt'], 5);
    columns.push({ key: 'payload', label: 'payload', value: (e) => e.payload ?? e.data ?? e.message });
    content.append(el('div', { class: 'toolbar' }, [events.length + ' most recent, newest first' + ($('live').checked ? ' (live)' : '')]));
    content.append(table(events, columns, { title: (e) => String(e.topic || 'Event') + ' #' + String(e.replayId ?? ''), empty: 'No events published yet.' }));
  }

  async function renderWebhooks(content) {
    const [subs, deliveries] = await Promise.all([api('/webhooks'), api('/webhooks/deliveries')]);
    const hooks = list(subs.body, 'webhooks');
    const sent = list(deliveries.body, 'deliveries').slice().reverse();
    content.append(heading('Subscriptions', String(hooks.length)));
    content.append(table(hooks, pick(hooks, ['id', 'topic', 'url', 'secret', 'createdAt'], 6), { title: (w) => 'Webhook ' + (w.id || ''), empty: 'No webhooks. POST /admin/orgs/<org>/webhooks to add one.' }));
    content.append(heading('Deliveries', String(sent.length)));
    content.append(table(sent, pick(sent, ['id', 'webhookId', 'topic', 'url', 'status', 'statusCode', 'attempts', 'error', 'deliveredAt', 'createdAt'], 8), {
      title: (d) => 'Delivery ' + (d.id || ''),
      empty: 'No deliveries yet.',
    }));
  }

  async function renderFaults(content) {
    const result = await api('/faults');
    const faults = list(result.body, 'faults');
    content.append(table(faults, pick(faults, ['id', 'method', 'path', 'pathPattern', 'status', 'statusCode', 'errorCode', 'latencyMs', 'probability', 'remaining', 'times'], 9), {
      title: (f) => 'Fault ' + (f.id || ''),
      empty: 'No fault rules. POST /admin/orgs/<org>/faults to inject one.',
    }));
  }

  async function renderRequests(content) {
    const result = await api('/requests?limit=200');
    const requests = list(result.body, 'requests').slice().reverse();
    const columns = [
      { key: 'timestamp', label: 'Time' },
      { key: 'method', label: 'Method' },
      { key: 'status', label: 'Status', cls: (r) => statusClass(r.status) },
      { key: 'durationMs', label: 'ms' },
      { key: 'path', label: 'Path' },
    ];
    content.append(el('div', { class: 'toolbar' }, [requests.length + ' most recent, newest first' + ($('live').checked ? ' (live)' : '')]));
    content.append(table(requests, columns, { title: (r) => String(r.method) + ' ' + String(r.path), empty: 'No API requests logged yet.' }));
  }

  async function renderSettings(content) {
    const result = await api('/settings');
    const settings = (result.body && result.body.settings) || {};
    const form = el('form', { class: 'settings' });
    const inputs = {};
    for (const [key, label, hint] of BOOLEAN_SETTINGS) {
      const input = el('input', { type: 'checkbox', id: 'set-' + key, checked: settings[key] === true });
      inputs[key] = input;
      form.append(el('label', { for: 'set-' + key, text: label }), input, el('div', { class: 'hint', text: hint }));
    }
    for (const [key, label, hint] of NUMBER_SETTINGS) {
      const input = el('input', { type: 'number', min: '0', step: '1', id: 'set-' + key, value: typeof settings[key] === 'number' ? settings[key] : '', placeholder: 'default' });
      inputs[key] = input;
      form.append(el('label', { for: 'set-' + key, text: label }), input, el('div', { class: 'hint', text: hint }));
    }
    const save = el('button', { type: 'submit', class: 'primary', text: 'Save settings' });
    form.append(el('span'), el('div', null, [save]));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const patch = {};
      for (const [key] of BOOLEAN_SETTINGS) patch[key] = inputs[key].checked;
      for (const [key] of NUMBER_SETTINGS) {
        const raw = inputs[key].value.trim();
        if (raw !== '') patch[key] = Number(raw);
      }
      save.disabled = true;
      const saved = await api('/settings', { method: 'PATCH', body: JSON.stringify(patch) });
      save.disabled = false;
      if (saved.ok) setStatus('Saved settings for ' + state.org + ' at ' + new Date().toLocaleTimeString(), false);
    });
    if (!result.ok) content.append(el('div', { class: 'empty', text: 'Could not load settings (HTTP ' + result.status + ').' }));
    content.append(form);
  }

  const RENDERERS = { records: renderRecords, bulk: renderBulk, events: renderEvents, webhooks: renderWebhooks, faults: renderFaults, requests: renderRequests, settings: renderSettings };

  async function render(options) {
    const quiet = options && options.quiet;
    for (const button of document.querySelectorAll('#tabs button[data-tab]')) {
      button.setAttribute('aria-selected', button.dataset.tab === state.tab ? 'true' : 'false');
    }
    renderSide();
    if (!state.org) {
      $('content').replaceChildren(el('div', { class: 'empty', text: 'No orgs. Create one with POST /admin/orgs.' }));
      return;
    }
    const ticket = ++state.loading;
    const next = el('div');
    if (!quiet) $('content').replaceChildren(el('div', { class: 'empty', text: 'Loading...' }));
    await RENDERERS[state.tab](next);
    if (ticket !== state.loading) return;
    const content = $('content');
    const scroll = content.scrollTop;
    content.replaceChildren(...next.childNodes);
    if (quiet) content.scrollTop = scroll;
  }

  function schedule() {
    clearInterval(state.timer);
    state.timer = 0;
    if (!$('live').checked || !LIVE_TABS.has(state.tab)) return;
    state.timer = setInterval(() => {
      if (!document.hidden) void render({ quiet: true });
    }, 2000);
  }

  function saveHash() {
    const params = new URLSearchParams();
    if (state.org) params.set('org', state.org);
    params.set('tab', state.tab);
    if (state.tab === 'records' && state.sobject) params.set('sobject', state.sobject);
    history.replaceState(null, '', '#' + params.toString());
  }

  function readHash() {
    const params = new URLSearchParams(location.hash.slice(1));
    const tab = params.get('tab');
    return { org: params.get('org') || '', tab: TABS.includes(tab) ? tab : 'records', sobject: params.get('sobject') || '' };
  }

  async function selectOrg(slug) {
    state.org = slug;
    state.sobject = state.sobject && slug === readHash().org ? state.sobject : '';
    closeDrawer();
    saveHash();
    await loadSummary();
    await render();
    schedule();
  }

  async function init() {
    const initial = readHash();
    state.tab = initial.tab;
    state.sobject = initial.sobject;
    const result = await api('');
    const orgs = list(result.body, 'orgs');
    const picker = $('org');
    picker.replaceChildren(...orgs.map((o) => el('option', { value: String(o.slug), text: o.name && o.name !== o.slug ? o.slug + ' (' + o.name + ')' : String(o.slug) })));
    const slugs = orgs.map((o) => String(o.slug));
    const chosen = slugs.includes(initial.org) ? initial.org : slugs.includes('hub') ? 'hub' : slugs[0] || '';
    picker.value = chosen;
    await selectOrg(chosen);
  }

  $('org').addEventListener('change', (event) => { state.sobject = ''; void selectOrg(event.target.value); });
  $('tabs').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-tab]');
    if (!button) return;
    state.tab = button.dataset.tab;
    closeDrawer();
    saveHash();
    void render();
    schedule();
  });
  $('live').addEventListener('change', schedule);
  $('refresh').addEventListener('click', async () => { await loadSummary(); await render(); });
  $('reset').addEventListener('click', async () => {
    if (!state.org) return;
    if (!confirm('Reset org "' + state.org + '"? This deletes its records, jobs, events and request log.')) return;
    const result = await api('/reset', { method: 'POST' });
    if (result.ok) { state.sobject = ''; await loadSummary(); await render(); setStatus('Reset ' + state.org, false); }
  });
  $('drawer-close').addEventListener('click', closeDrawer);
  $('drawer-copy').addEventListener('click', () => {
    const text = $('drawer-body').textContent || '';
    if (navigator.clipboard) void navigator.clipboard.writeText(text).then(() => setStatus('Copied to clipboard', false));
  });
  document.addEventListener('keydown', (event) => {
    if (event.target && /^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName)) return;
    if (event.key === 'Escape') closeDrawer();
    if (event.key === 'r' && !event.metaKey && !event.ctrlKey) void render();
  });
  void init();
})();
</script>
</body>
</html>
`
