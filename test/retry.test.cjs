const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cooldownDeadline, httpDate, retryDelay } = require('../out/retry');

const policy = {
  transientCodes: ['tokens_busy'],
  terminalCodes: ['spent'],
  jsonSecondsPath: ['error', 'seconds'],
  trustHeaderOnly429: false,
  trustJsonSeconds429: false,
};
const empty = Buffer.from('{}');
const temporary = (seconds) => Buffer.from(JSON.stringify({ error: { code: 'tokens_busy', seconds } }));
const date = Date.UTC(2026, 11, 4, 21);
const retry = (...values) => values.flatMap((value) => ['Retry-After', value]);

test('HTTP-date formats and fifty-year interpretation', () => {
  for (const value of [
    'Fri, 04 Dec 2026 21:00:02 GMT', 'Friday, 04-Dec-26 21:00:02 GMT', 'Fri Dec  4 21:00:02 2026',
  ]) assert.equal(httpDate(value, date), date + 2000);
  assert.equal(httpDate('Tuesday, 06-Nov-94 08:49:37 GMT', date), undefined);
  assert.equal(httpDate('Sunday, 06-Nov-94 08:49:37 GMT', date), Date.UTC(1994, 10, 6, 8, 49, 37));
  assert.equal(httpDate('Fri, 31 Feb 2026 21:00:02 GMT', date), undefined);
  assert.equal(httpDate('Fri, 04 Dec 2026 21:00:02 UTC', date), undefined);
});

test('valid header takes precedence, malformed or duplicate headers fall back to the configured field', () => {
  assert.equal(retryDelay(retry('3'), temporary(6), policy), 3000);
  assert.equal(retryDelay(retry('Fri, 04 Dec 2026 21:00:02 GMT'), temporary(6), policy, date), 2000);
  assert.equal(retryDelay(retry('Fri, 04 Dec 2026 20:59:02 GMT'), temporary(6), policy, date), 250);
  assert.equal(retryDelay(retry('0'), temporary(6), policy), 250);
  for (const headers of [[], retry('bad'), retry('2', '3'), retry('2, 3'), retry('1.5')]) {
    assert.equal(retryDelay(headers, temporary(0.34512), policy), 346);
  }
  for (const value of [-1, '3', null, {}, undefined]) {
    assert.equal(retryDelay([], temporary(value), policy), undefined);
  }
});

test('delay alone cannot authorize a replay unless its specific form was enabled', () => {
  const ambiguous = Buffer.from('{"error":{"code":"unknown","seconds":2}}');
  assert.equal(retryDelay(retry('1'), ambiguous, policy), undefined);
  assert.equal(retryDelay([], ambiguous, policy), undefined);
  assert.equal(retryDelay(retry('1'), empty, { ...policy, trustHeaderOnly429: true }), 1000);
  assert.equal(retryDelay([], ambiguous, { ...policy, trustJsonSeconds429: true }), 2000);
  for (const code of ['insufficient_quota', 'spent']) {
    const terminal = Buffer.from(JSON.stringify({ error: { code, type: 'tokens_busy', seconds: 2 } }));
    assert.equal(retryDelay(retry('1'), terminal, { ...policy, trustHeaderOnly429: true }), undefined);
    assert.equal(retryDelay([], terminal, { ...policy, trustJsonSeconds429: true }), undefined);
  }
  assert.equal(retryDelay(retry('1'), Buffer.from('bad-json'), policy), undefined);
});

test('overflow fails closed without a wrapped timer', () => {
  const delay = retryDelay(retry('9'.repeat(50)), temporary(1), policy);
  assert.equal(delay, Infinity);
  assert.equal(cooldownDeadline(10, delay), Infinity);
  assert.equal(cooldownDeadline(10, 250), 260);
});
