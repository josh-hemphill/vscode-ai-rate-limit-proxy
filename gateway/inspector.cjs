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
    row.elapsed = Math.round(performance.now() - row.start);
    change(row);
    refresh();
  };
  function onEvent(event) {
    const { requestId: id, kind } = event;
    if (id > highestId && (kind === 'accepted' || (kind === 'response' && event.source === 'local'))) {
      highestId = id;
      if (rows.size === 100) rows.delete(rows.keys().next().value);
      rows.set(id, { id, mode: event.profile === 'bind' ? 'Bind' : event.profile === 'xml' ? 'XML' : event.profile === 'native' ? 'Native' : 'Unknown',
        start: performance.now(), attempts: 0, history: [], state: 'Queued', done: false });
    }
    update(id, row => {
      const attempt = row.history.at(-1);
      switch (kind) {
        case 'no-affinity': row.unbound = true; break;
        case 'failover': row.previousSlot = event.previousSlot; break;
        case 'cooldown':
          row.retry = 'Verified 429';
          if (attempt) {
            attempt.status = 429;
            attempt.verifiedAt = row.elapsed;
            attempt.cooldown = Number.isFinite(event.waitMs) ? Math.max(0, Math.round(event.waitMs)) : 'Unbounded';
          }
          row.state = 'Cooling down';
          break;
        case 'response':
          if (attempt && event.source === 'upstream') attempt.status = event.status;
          row.status = event.status;
          row.state = event.source === 'local' ? 'Rejected' : 'Receiving';
          if (event.source === 'local') row.done = true;
          break;
        case 'cancelled': row.state = 'Cancelled'; break;
        case 'stream-error': row.state = 'Interrupted'; break;
        case 'complete': row.state = row.status === 429 ? 'Rate limited' : event.completion === 'missing-marker' ? 'Missing DONE' : 'Complete'; break;
      }
    });
  }
  return {
    onEvent,
    onAttempt: (id, slot) => update(id, row => {
      // The dispatcher permits one retry. Only an actual dispatch creates an entry.
      if (row.history.length === 2) return;
      row.history.push({ slot, at: row.elapsed });
      row.attempts++;
      delete row.status;
      row.slot = slot;
      row.state = 'Upstream';
    }),
    onFinish: id => update(id, row => {
      if (row.state === 'Receiving') row.state = row.status === 429 ? 'Rate limited' : 'Complete';
      row.done = true;
    }),
    clear() { rows.clear(); refresh(); },
    snapshot: () => [...rows.values()].reverse().map(row => ({ ...row, history: row.history.map(a => ({ ...a })) })),
  };
}

function describeAttempts(history) {
  return history.map(({ slot, at, status, cooldown }, index) => {
    const first = history[0];
    const action = index === 0 ? 'Start' : first.slot === slot ? 'Same-key retry' : 'Failover';
    const gap = index && first.verifiedAt !== undefined ? ' (' + (at - first.verifiedAt) + ' ms after 429)' : '';
    const result = status === undefined ? '' : ' · HTTP ' + status;
    const limit = cooldown === undefined ? '' : ' · Verified 429 · Cooldown ' +
      (typeof cooldown === 'number' ? cooldown + ' ms' : cooldown);
    return action + ' · Slot ' + slot + ' at +' + at + ' ms' + gap + (limit || result);
  }).join('\n');
}

function render(rows) {
  const escape = value => String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const labels = ['ID', 'Mode', 'Key slot', 'Affinity', 'Attempts', 'Attempt history', 'HTTP', 'ms', 'Outcome'];
  const cells = rows.map(r => [r.id, r.mode,
    r.previousSlot ? r.previousSlot + ' → ' + r.slot : r.slot, r.unbound ? 'No hint' : undefined, r.attempts, describeAttempts(r.history) || undefined, r.status, r.elapsed, r.state]
    .map((value, i) => '<td data-label="' + labels[i] + '">' + escape(value) + '</td>').join(''));
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{padding:16px}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{text-align:left;padding:8px;border-bottom:1px solid var(--vscode-panel-border)}
td:nth-child(6){white-space:pre-line;line-height:1.6}th{color:var(--vscode-descriptionForeground)}td:last-child{font-weight:600}
@media (max-width: 850px) {
  thead{position:absolute;clip-path:inset(100%);width:1px;overflow:hidden}
  table,tbody{display:block}
  tr{display:flex;flex-wrap:wrap;gap:6px 16px;padding:12px 0;border-bottom:1px solid var(--vscode-panel-border)}
  td{display:block;padding:0;border:0;overflow-wrap:anywhere}
  td::before{content:attr(data-label) " ";color:var(--vscode-descriptionForeground);font-weight:normal}
  td:nth-child(6){order:1;width:100%}
  td:nth-child(6)::before{display:block}
}</style></head>
<body><h2>Gateway requests</h2><p>Latest 100 · In memory · Times from admission · Cooldown applies to the indicated slot</p>
<table><thead><tr>${labels.map(label => '<th scope="col">' + label + '</th>').join('')}</tr></thead>
<tbody>${cells.map(c => '<tr>' + c + '</tr>').join('')}</tbody></table>
${rows.length ? '' : '<p>Waiting for requests…</p>'}</body></html>`;
}
module.exports = { inspector, render };
