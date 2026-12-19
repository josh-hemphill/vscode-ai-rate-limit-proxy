'use strict';
const { startListener } = require('../out/proxy');
const { xmlAdapter } = require('./xml.cjs');
const { bindAdapter } = require('./bind.cjs');

async function startGateway(profiles, trace, { ca, run, limits, binder } = {}) {
  const expected = binder ? ['native', 'xml', 'bind'] : ['native', 'xml'];
  const ids = new Set(profiles.map(p => p.id));
  if (profiles.length !== expected.length || !expected.every(id => ids.has(id))) {
    throw new Error('Unexpected Gateway profiles');
  }
  const adapters = new Map([['xml', xmlAdapter(run)]]);
  if (binder) adapters.set('bind', bindAdapter(binder));
  const proxy = await startListener({ port: 0 }, profiles, {
    ca, limits, rejectOrigin: true, adapters,
    onEvent: trace.onEvent, onAttempt: trace.onAttempt, onFinish: trace.onFinish,
  });
  return { ...proxy, async stop() {
    await proxy.stop();
    await binder?.drain();
  } };
}
module.exports = { startGateway };
