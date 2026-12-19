'use strict';

// No raw events retained. One row per request, in admission order.
function inspector(refresh = () => {}) {
  const rows = new Map();
  // First events arrive synchronously in listener sequence order. Remember
  // admission across clear/eviction so late failures cannot recreate old rows.
  let highestId = 0;
  const update = (id, change) => {
    const row = rows.get(id);
    if (!row || row.done) return;
    change(row);
    row.elapsed = Math.round(performance.now() - row.start);
    refresh();
  };
  function onEvent(event) {
    const { requestId: id, kind } = event;
    if (id > highestId && (kind === 'accepted' || (kind === 'response' && event.source === 'local'))) {
      highestId = id;
      if (rows.size === 100) rows.delete(rows.keys().next().value);
      rows.set(id, { id, mode: event.profile === 'bind' ? 'Bind' : event.profile === 'xml' ? 'XML' : event.profile === 'native' ? 'Native' : 'Unknown',
        start: performance.now(), attempts: 0, state: 'Queued', done: false });
    }
    update(id, row => {
      switch (kind) {
        case 'no-affinity': row.unbound = true; break;
        case 'failover': row.previousSlot = event.previousSlot; break;
        case 'cooldown':
          row.retry = 'Verified 429';
          row.status = 429;
          row.state = 'Cooling down';
          break;
        case 'response':
          row.status = event.status;
          row.state = event.source === 'local' ? 'Rejected' : 'Receiving';
          if (event.source === 'local') row.done = true;
          break;
        case 'cancelled': row.state = 'Cancelled'; break;
        case 'stream-error': row.state = 'Interrupted'; break;
        case 'complete': row.state = event.completion === 'missing-marker' ? 'Missing DONE' : 'Complete'; break;
      }
    });
  }
  return {
    onEvent,
    onAttempt: (id, slot) => update(id, row => {
      row.attempts++;
      row.slot = slot;
      row.state = 'Upstream';
    }),
    onFinish: id => update(id, row => {
      if (row.state === 'Receiving') row.state = row.status === 429 ? 'Rate limited' : 'Complete';
      row.done = true;
    }),
    clear() { rows.clear(); refresh(); },
    snapshot: () => [...rows.values()].reverse().map(row => ({ ...row })),
  };
}

function render(rows) {
  const escape = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const cells = rows.map(r => [r.id, r.mode,
    r.previousSlot ? r.previousSlot + ' → ' + r.slot : r.slot, r.unbound ? 'No hint' : undefined, r.attempts, r.retry, r.status, r.elapsed, r.state]
    .map(value => '<td>' + escape(value) + '</td>').join(''));
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{padding:16px}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:8px;border-bottom:1px solid var(--vscode-panel-border)}
th{color:var(--vscode-descriptionForeground)}td:last-child{font-weight:600}</style></head>
<body><h2>Gateway requests</h2><p>Latest 100 · In memory · Elapsed time at last event</p>
<table><thead><tr><th>ID</th><th>Mode</th><th>Key slot</th><th>Affinity</th><th>Attempts</th><th>Retry</th><th>HTTP</th><th>ms</th><th>Outcome</th></tr></thead>
<tbody>${cells.map(c => '<tr>' + c + '</tr>').join('')}</tbody></table>
${rows.length ? '' : '<p>Waiting for requests…</p>'}</body></html>`;
}
module.exports = { inspector, render };
