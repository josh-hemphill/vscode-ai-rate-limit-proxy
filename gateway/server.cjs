'use strict';
const { startListener } = require('../out/proxy');
const { xmlAdapter } = require('./xml.cjs');

function startGateway(profiles, trace, { ca, run, limits } = {}) {
  if (profiles.length !== 2 || new Set(profiles.map(p => p.id)).size !== 2
      || profiles.some(p => !['native', 'xml'].includes(p.id))) throw new Error('Expected native and XML profiles');
  return startListener({ port: 0 }, profiles, {
    ca, limits, rejectOrigin: true, adapters: new Map([['xml', xmlAdapter(run)]]),
    onEvent: trace.onEvent, onAttempt: trace.onAttempt, onFinish: trace.onFinish,
  });
}
module.exports = { startGateway };
