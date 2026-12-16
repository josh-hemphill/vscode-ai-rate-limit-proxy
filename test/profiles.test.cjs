const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, mkdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DispatchQueue, DispatchUnavailable } = require('../out/dispatch');
const { ProfileStore, passThrough, profileDirectory } = require('../out/profiles');
const { validateEndpoints } = require('../out/proxy');

const profile = {
  id: 'alpha', auth: 'api-key', upstream: 'https://example.org/v1/chat/completions',
  localKey: 'local-credential', keys: ['provider-credential'], retry: passThrough,
};

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'profile-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const storage = cache => ({
  async get(k) { return cache.get(k); },
  async store(k, value) { cache.set(k, value); },
  async delete(k) { cache.delete(k); },
});

test('separate profile caches cannot revive obsolete credentials after replacement or deletion', async t => {
  const root = await directory(t);
  const dir = join(root, 'User', 'globalStorage', 'ext');
  const secondary = join(root, 'User', 'profiles', 'abcd', 'globalStorage', 'ext');
  assert.equal(profileDirectory(secondary), dir);
  const current = new Map();
  const a = new ProfileStore(dir, storage(current));
  await a.commit(profile.id, undefined, profile);
  const previous = (await a.list()).get(profile.id);
  const b = new ProfileStore(secondary, storage(new Map(current)));
  assert.deepEqual(await b.snapshot(), [profile]);
  await a.commit(profile.id, previous, { ...profile, keys: ['new-key'] });
  await assert.rejects(b.snapshot(), /Reload/);
  await assert.rejects(b.commit(profile.id, previous, profile), /another window/);
  const revision = (await a.list()).get(profile.id);
  const [next] = await a.snapshot();
  assert.equal(next.localKey, profile.localKey);
  assert.deepEqual(next.keys, ['new-key']);
  const raw = await readFile(join(dir, 'profiles.json'), 'utf8');
  assert.doesNotMatch(raw, /credential|example.org|new-key/);
  await a.commit(profile.id, revision);
  assert.deepEqual(await b.snapshot(), []);
  await assert.rejects(b.commit(profile.id, revision, profile), /another window/);
  assert.equal(current.size, 0);
});

test('concurrent writers, partial failures and corrupted records fail closed and allow recovery', async t => {
  const dir = await directory(t);
  const cache = new Map();
  const secrets = storage(cache);
  const a = new ProfileStore(dir, secrets);
  const b = new ProfileStore(dir, storage(cache));
  const results = await Promise.allSettled([a, b].map(store => store.commit(profile.id, undefined, profile)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const revision = (await a.list()).get(profile.id);
  secrets.store = async () => { throw new Error('storage failure'); };
  await assert.rejects(a.commit(profile.id, revision, profile), /system keyring/);
  assert.deepEqual(await b.snapshot(), [profile]);
  cache.set([...cache.keys()][0], '{}');
  await assert.rejects(a.snapshot(), /Reload/);
  await b.commit(profile.id, revision);
  const failed = await directory(t);
  const fault = new ProfileStore(failed, {
    ...storage(cache),
    async store(k, v) {
      cache.set(k, v);
      await mkdir(join(failed, 'profiles.json'));
    },
  });
  await assert.rejects(fault.commit(profile.id, undefined, profile), /publish/);
  assert.equal(cache.size, 0);
});

test('invalid routes, duplicate credentials, aliases and oversized pools are rejected', () => {
  const second = { ...profile, localKey: 'other-local', keys: ['other-provider'], id: 'beta' };
  validateEndpoints([profile, second]);
  for (const changes of [
    { id: 'default' }, { id: 'alpha' }, { id: '../bad' }, { localKey: profile.localKey },
    { keys: profile.keys }, { keys: ['a', 'a'] }, { keys: [] },
    { keys: Array.from({ length: 9 }, (_, i) => 'k' + i) }, { upstream: 'http://bad' },
  ]) assert.throws(() => validateEndpoints([profile, { ...second, ...changes }]));
});

test('queued dispatch rechecks newly published cooldowns, pinned eligibility and mixed busy deadlines', async () => {
  const queue = new DispatchQueue(() => performance.now(), 2);
  const signal = new AbortController().signal;
  const enter = (ms, index) => queue.enter(performance.now() + ms, signal, index);
  const a = await enter(500);
  const b = await enter(500);
  const mixed = enter(40);
  a.release(Infinity);
  await assert.rejects(mixed, e => e instanceof DispatchUnavailable && e.cooldownUntil === undefined);
  const pending = enter(500);
  b.release();
  const free = await pending;
  assert.equal(free.index, b.index);
  free.release();
  await assert.rejects(enter(500, a.index), e => e.cooldownUntil === Infinity);
  const last = await enter(500);
  last.release(Infinity);
  await assert.rejects(enter(500), e => e.cooldownUntil === Infinity);
});

test('all cooling waits for the earliest available key within the budget', async () => {
  const queue = new DispatchQueue(() => performance.now(), 2);
  const signal = new AbortController().signal;
  const enter = () => queue.enter(performance.now() + 1500, signal);
  const first = await enter();
  const second = await enter();
  const until = performance.now() + 60;
  first.release(Infinity);
  second.release(until);
  const next = await enter();
  assert.ok(performance.now() >= until);
  assert.equal(next.index, second.index);
  next.release();
});

test('snapshot cannot observe a half-written profile, stale editor cannot overwrite its replacement', async t => {
  const dir = await directory(t);
  const cache = new Map();
  const second = new ProfileStore(dir, storage(cache));
  const first = new ProfileStore(dir, {
    ...storage(cache),
    async store(k, v) {
      cache.set(k, v);
      await assert.rejects(second.snapshot(), /busy/);
    },
  });
  await first.commit(profile.id, undefined, profile);
  const revision = (await first.list()).get(profile.id);
  await second.commit(profile.id, revision);
  const replacement = { ...profile, localKey: 'rotated' };
  await second.commit(profile.id, undefined, replacement);
  await assert.rejects(first.commit(profile.id, revision, profile), /changed/);
  assert.deepEqual(await first.snapshot(), [replacement]);
  await assert.rejects(second.commit('another', undefined, { ...profile, id: 'another' }), /distinct keys/);
});

test('a failed publication and failed rollback reports unused credentials without exposing keys', async t => {
  const dir = await directory(t);
  const cache = new Map();
  const store = new ProfileStore(dir, storage(cache));
  await store.commit(profile.id, undefined, profile);
  const revision = (await store.list()).get(profile.id);
  const fault = new ProfileStore(dir, {
    ...storage(cache),
    async store(k, v) {
      cache.set(k, v);
      // Block the new revision's temporary index without touching the published file.
      await mkdir(join(dir, 'profiles.json.' + k.split('.').at(-1)));
    },
    async delete() { throw new Error('private failure'); },
  });
  await assert.rejects(fault.commit(profile.id, revision, { ...profile, keys: ['sensitive-key'] }), error => {
    assert.match(error.message, /not published.*unused credentials could not be deleted/);
    assert.doesNotMatch(error.message, /private failure|sensitive-key/);
    return true;
  });
  assert.equal(cache.size, 2);
  assert.deepEqual(await store.snapshot(), [profile]);
});

test('reject unknown strategies and non-boolean authorization without making a change', async t => {
  const store = new ProfileStore(await directory(t), storage(new Map()));
  for (const fields of [{ strategy: 'unknown' }, { strategy: null }, { allowKeyFailover: 'true' }]) {
    await assert.rejects(store.commit(profile.id, undefined, { ...profile, ...fields }));
    assert.equal((await store.list()).size, 0);
  }
});
