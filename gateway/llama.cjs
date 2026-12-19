'use strict';
const { createHash } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { request } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { promisify } = require('node:util');

// Same Linux CPU archive as Sidecar 0.1.2. Extract the verified snapshot,
// never a second read of the user-selected path.
const digest = 'cb0a1c72bfb20ae7d232f155626eeecbb1a61267804e305987ad992e13324c95';
const maxBytes = 256 * 1024;
function check(ok) {
  if (!ok) throw new Error('Local binder unavailable');
}

async function stage(archive, dir, signal) {
  const info = await stat(archive);
  check(info.isFile() && info.size <= 20 * 1024 * 1024);
  const bytes = await readFile(archive, { signal });
  check(createHash('sha256').update(bytes).digest('hex') === digest);
  await writeFile(join(dir, 'cpu.tar.gz'), bytes, { signal });
  await promisify(execFile)('/usr/bin/tar', ['-xzf', 'cpu.tar.gz'], {
    cwd: dir, env: {}, signal, timeout: 5000, killSignal: 'SIGKILL',
  });
}

// Use a Unix socket directly. No proxy discovery, redirects or TCP fallback.
function exchange(socketPath, signal, body) {
  const data = body && Buffer.from(JSON.stringify(body));
  check(!data || data.length <= maxBytes);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, agent: false, signal,
      path: data ? '/v1/chat/completions' : '/health', method: data ? 'POST' : 'GET',
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
    }, async res => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          check(size <= maxBytes);
          chunks.push(chunk);
        }
        check(res.complete && res.statusCode === 200);
        resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function infer(archive, model, body, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(60000)]);
  signal.throwIfAborted();
  check(isAbsolute(model) && model.endsWith('.gguf') && (await stat(model)).isFile());
  const dir = await mkdtemp(join(tmpdir(), 'gw-'));
  try {
    await stage(archive, dir, signal);
    const socket = join(dir, 'bind.sock');
    check(Buffer.byteLength(socket) < 108);
    signal.throwIfAborted();
    const child = spawn(join(dir, 'llama-b9283/llama-server'), [
      '--offline', '--host', socket, '--no-ui', '--log-disable', '--model', model,
      '--alias', 'binder', '--reasoning', 'off', '-c', '4096', '-np', '1', '-t', '4',
    ], { cwd: dir, env: {}, stdio: 'ignore' });
    const closed = new Promise(resolve => child.once('close', resolve));
    let failed = false;
    child.once('error', () => { failed = true; });
    try {
      for (;;) {
        signal.throwIfAborted();
        check(!failed && child.exitCode === null && child.signalCode === null);
        const ready = await exchange(socket, signal).catch(() => null);
        if (ready?.status === 'ok') break;
        await sleep(100, undefined, { signal });
      }
      const reply = await exchange(socket, signal, body);
      check(reply.choices?.length === 1 && reply.choices[0].finish_reason === 'stop');
      return JSON.parse(reply.choices[0].message.content);
    } finally {
      if (child.pid && child.exitCode === null) child.kill('SIGKILL');
      await closed;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// One CPU model at a time. Refuse concurrent plans rather than queueing
// inference beyond the response deadline or sharing model state.
function localBinder(archive, model) {
  let active;
  return {
    async run(body, signal) {
      check(!active);
      active = infer(archive, model, body, signal);
      try { return await active; } finally { active = undefined; }
    },
    async drain() { await active?.catch(() => {}); },
  };
}
module.exports = { localBinder, exchange };
