const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:https');
const { connect } = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const vscode = require('vscode');
const { name, publisher } = require('../package.json');
const loadExtension = require('./helpers/load-extension.cjs');
const { readCertificate } = require('./helpers/tls.cjs');

function listening(port) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function configuredHost(config, clipboard) {
  const credentials = readCertificate(process.env.RATE_LIMIT_PROXY_TEST_CERT_DIR);
  const attempts = [];
  const upstream = createServer(credentials, (request, response) => {
    request.resume();
    attempts.push(request.headers.authorization);
    if (attempts.length >= 4) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: private-text\n\n');
      if (attempts.length === 6) setTimeout(() => response.destroy(), 40);
      else response.end();
      return;
    }
    if (attempts.length === 3) return response.end('fixture success');
    response.writeHead(429, { 'retry-after': '6', 'content-type': 'application/json' });
    response.end('{"error":{"code":"fixture_busy"}}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = 19427;
  const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
  const upstreamUrl = `https://127.0.0.1:${upstream.address().port}/v1/chat/completions`;
  const subscriptions = [];
  const shared = new Map();
  let keyWrites = 0;
  let releaseStorage;
  let storageEntered;
  const stored = new Promise((resolve) => { storageEntered = resolve; });
  const firstWrite = new Promise((resolve) => { releaseStorage = resolve; });
  const context = {
    subscriptions,
    globalStorageUri: { fsPath: process.env.RATE_LIMIT_PROXY_TEST_CERT_DIR },
    secrets: {
      async get(key) { return shared.get(key); },
      async delete(key) { shared.delete(key); },
      async store(key, value) {
        if (key === 'rateLimitProxy.localKey' && ++keyWrites === 1) {
          storageEntered();
          await firstWrite;
        }
        shared.set(key, value);
      },
    },
    globalState: {
      get: (key) => shared.get(key),
      async update(key, value) { shared.set(key, value); },
    },
  };
  const set = (key, value) => config.update(key, value, vscode.ConfigurationTarget.Global);

  const windows = [];
  async function until(predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (predicate()) return;
      await sleep(10);
    }
    assert.fail('The expected extension state was not reached');
  }

  function windowFixture(id, chooseErrorAction, workspace = vscode.workspace) {
    const notifications = [];
    const logs = [];
    const endpointPrompts = [];
    const inputs = [];
    const picks = [];
    let confirmation;
    const extension = loadExtension({
      env: vscode.env,
      workspace,
      UIKind: vscode.UIKind,
      StatusBarAlignment: vscode.StatusBarAlignment,
      ConfigurationTarget: vscode.ConfigurationTarget,
      commands: {
        executeCommand: (name, ...args) => vscode.commands.executeCommand(
          name.startsWith('rateLimitProxy.') ? id + '.' + name : name, ...args,
        ),
        registerCommand: (name, handler) => vscode.commands.registerCommand(id + '.' + name, handler),
      },
      window: {
        createStatusBarItem: vscode.window.createStatusBarItem,
        async showInputBox({ password, value }) {
          if (inputs.length) return inputs.shift();
          if (password) return 'fixture-upstream-key';
          endpointPrompts.push(value);
          return upstreamUrl;
        },
        showQuickPick: async (choices) => {
          const index = picks.shift() ?? 0;
          return choices[index];
        },
        async showErrorMessage(message, ...choices) {
          notifications.push({ message, choices });
          if (choices.includes(chooseErrorAction)) return chooseErrorAction;
        },
        async showWarningMessage(message, ...choices) {
          notifications.push({ message, choices });
          if (choices[0]?.modal) return Array.isArray(confirmation) ? confirmation.shift() : confirmation;
        },
        async showInformationMessage(message) { notifications.push({ message }); },
        createOutputChannel(...args) {
          const output = vscode.window.createOutputChannel(...args);
          return {
            info(message) { logs.push(message); output.info(message); },
            show: () => output.show(),
            dispose: () => output.dispose(),
          };
        },
      },
    });
    extension.activate(context);
    const fixture = {
      extension, notifications, logs, endpointPrompts,
      async configure(values, index) {
        inputs.push(...values);
        picks.push(index);
        await fixture.run('configure');
      },
      async manage(values, indices, confirm) {
        inputs.push(...values);
        picks.push(...indices);
        confirmation = confirm;
        await fixture.run('manageEndpoints');
        assert.equal(inputs.length + picks.length, 0);
      },
      run: (name) => vscode.commands.executeCommand(id + '.rateLimitProxy.' + name),
    };
    windows.push(fixture);
    return fixture;
  }

  const owner = windowFixture('auditOwner', 'Configure');
  const other = windowFixture('auditOther');
  const send = (key) => fetch(endpoint, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });

  try {
    await set('port', port);
    await set('waitBudgetSeconds', 1);
    await owner.run('start');
    assert.deepEqual(owner.notifications.at(-1), {
      message: 'Run AI Rate Limit Proxy: Configure to set up the upstream endpoint.',
      choices: ['Configure'],
    });
    await until(() => shared.has('rateLimitProxy.upstreamCredential'));
    await set('transientCodes', ['fixture_busy']);

    const starting = owner.run('start');
    await Promise.race([stored, starting.then(() => assert.fail('Start returned before storing the initial key'))]);
    const original = await clipboard.readText();
    await other.run('copyKey');
    assert.equal(await clipboard.readText(), original);
    assert.match(other.notifications.at(-1).message, /window running the proxy/);
    releaseStorage();
    await starting;
    assert.equal(keyWrites, 1);
    await owner.run('copyEndpoint');
    assert.equal(await clipboard.readText(), endpoint);
    await owner.run('copyKey');
    const key = await clipboard.readText();
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    await owner.run('copyKey');
    assert.equal(await clipboard.readText(), key);
    const unauthorized = await send('incorrect');
    assert.equal(unauthorized.status, 401);
    await unauthorized.text();
    const overBudget = await send(key);
    assert.equal(overBudget.status, 429);
    assert.deepEqual(await overBudget.json(), { error: { code: 'fixture_busy' } });
    assert.equal(attempts.length, 1);

    await set('waitBudgetSeconds', 20);
    await owner.run('disableAutoStart');
    assert.equal(shared.get('rateLimitProxy.autoStart'), false);
    assert.equal(await listening(port), true);
    await owner.run('start');
    assert.equal(shared.get('rateLimitProxy.autoStart'), true);
    assert.match(owner.notifications.at(-1).message, /Run Stop, then Start/);
    await owner.run('stop');
    await owner.run('start');
    const pending = send(key);
    await until(() => owner.logs.filter((line) => line.includes('Cooldown')).length === 2);
    await other.run('cancelPendingRetries');
    assert.match(other.notifications.at(-1).message, /window running the proxy/);
    await other.run('stop');
    assert.match(other.notifications.at(-1).message, /run Stop there/);
    assert.equal(shared.get('rateLimitProxy.autoStart'), true);
    assert.equal(await listening(port), true);
    await owner.run('cancelPendingRetries');
    assert.match(owner.notifications.at(-1).message, /Cancelled 1 pending proxy retry/);
    const cancelled = await pending;
    assert.equal(cancelled.status, 429);
    await cancelled.text();
    assert.equal(attempts.length, 2);

    await owner.run('stop');
    assert.equal(shared.get('rateLimitProxy.autoStart'), false);
    await owner.run('start');
    const success = await send(key);
    assert.equal(success.status, 200);
    assert.equal(await success.text(), 'fixture success');
    assert.deepEqual(attempts, Array(3).fill('Bearer fixture-upstream-key'));
    for (let i = 0; i < 2; i++) assert.match(await (await send(key)).text(), /private-text/);
    assert.equal(owner.notifications.filter(n => n.message.includes('without [DONE]')).length, 1);
    await assert.rejects(send(key).then(r => r.text()));
    await until(() => owner.notifications.some(n => n.message.includes('interrupted')));
    assert.ok(!JSON.stringify([owner.logs, owner.notifications]).includes('private-text'));
    await owner.run('stop');
    assert.equal(await listening(port), false);
    await set('streamIdleSeconds', -1);
    await owner.run('start');
    assert.match(owner.notifications.at(-1).message, /streamIdleSeconds/);
    await set('streamIdleSeconds', undefined);

    for (const invalid of [0, 1.5, 2147484]) {
      await set('waitBudgetSeconds', invalid);
      await owner.run('start');
      const error = owner.notifications.at(-1);
      assert.deepEqual(error.choices, ['Open Wait Budget Settings']);
      assert.match(error.message, /rateLimitProxy\.waitBudgetSeconds in User Settings.*1 to 2147483/);
      assert.equal(await listening(port), false);
    }
    await set('waitBudgetSeconds', undefined);
    assert.equal(vscode.workspace.getConfiguration('rateLimitProxy').get('waitBudgetSeconds'), 80);

    // Simulate an extension host missing the new setting's registration at startup.
    shared.set('rateLimitProxy.autoStart', true);
    const missing = windowFixture('auditMissingBudget', undefined, {
      isTrusted: true,
      getConfiguration: (section) => ({
        inspect: (key) => key === 'waitBudgetSeconds' ? undefined : vscode.workspace.getConfiguration(section).inspect(key),
      }),
    });
    await until(() => missing.logs.some((line) => line.includes('Listening')));
    assert.equal(await listening(port), true);
    await missing.run('stop');

    // Even if the host reports workspace values, only User settings should apply.
    const scoped = windowFixture('auditScope', undefined, {
      isTrusted: true,
      getConfiguration: (section) => ({
        inspect: (key) => key === 'waitBudgetSeconds'
          ? { defaultValue: 80, workspaceValue: 0, workspaceFolderValue: 0 }
          : vscode.workspace.getConfiguration(section).inspect(key),
      }),
    });
    await scoped.run('start');
    assert.equal(await listening(port), true);
    await scoped.run('stop');

    await owner.manage(['work', upstreamUrl, 'work-one', 'work-two', ''], [0, 0, 0, 0], undefined);
    const storedProfiles = () => [...shared.keys()].filter(k => k.startsWith('rateLimitProxy.profile.'));
    assert.equal(storedProfiles().length, 0);
    await owner.manage(['work', upstreamUrl, 'work-one', 'work-two', ''], [0, 0, 0, 0], 'Save');
    assert.equal(storedProfiles().length, 1);
    const readProfile = () => JSON.parse(shared.get(storedProfiles()[0]));
    const originalProfile = readProfile();
    assert.equal(originalProfile.strategy, 'sticky');
    assert.equal(originalProfile.allowKeyFailover, false);
    await owner.manage([], [1, 4, 1], undefined);
    assert.deepEqual(readProfile(), originalProfile);
    await owner.manage([], [1, 4, 1], 'Save');
    assert.equal(readProfile().strategy, 'roundRobin');
    await owner.manage([], [1, 4, 1], 'Save');
    assert.equal(readProfile().strategy, 'sticky');
    await owner.manage([], [1, 1, 1], ['Copy & Allow Failover', 'Save']);
    assert.equal(readProfile().allowKeyFailover, true);
    await owner.manage(['work-three', 'work-four', ''], [1, 0], 'Save');
    assert.equal(readProfile().allowKeyFailover, false);
    assert.match(owner.notifications.at(-2).choices[0].detail, /clears permission to retry on another key/);
    assert.equal(readProfile().localKey, originalProfile.localKey);
    const legacy = readProfile();
    delete legacy.strategy;
    delete legacy.allowKeyFailover;
    shared.set(storedProfiles()[0], JSON.stringify(legacy));
    await owner.run('start');
    assert.ok(owner.logs.some(line => line.includes('[work] Sticky conversations') && line.includes('Same-key retry only')));
    await owner.run('copyKey');
    assert.equal(await clipboard.readText(), key, 'default key survives adding another route');
    await other.manage([], [1, 2], 'Remove');
    assert.equal(storedProfiles().length, 0);
    // Other windows stage changes for restart; the active snapshot stays valid.
    await owner.run('stop');
    await set('upstreamUrl', '');
    await owner.manage(['work', upstreamUrl, 'work-new', ''], [0, 0, 0], 'Save');
    const previousCredential = shared.get('rateLimitProxy.upstreamCredential');
    await owner.configure([upstreamUrl, 'work-new'], 1);
    assert.match(owner.notifications.at(-1).message, /already belong to work.*No changes saved/);
    const unchanged = vscode.workspace.getConfiguration('rateLimitProxy');
    assert.equal(unchanged.get('upstreamUrl'), '');
    assert.equal(unchanged.get('upstreamAuth'), 'bearer');
    assert.equal(shared.get('rateLimitProxy.upstreamCredential'), previousCredential);
    await owner.run('start');
    await owner.run('copyEndpoint');
    const namedUrl = await clipboard.readText();
    assert.equal(namedUrl, endpoint.replace('/v1/', '/profiles/work/v1/'));
    await owner.run('copyKey');
    const namedKey = await clipboard.readText();
    assert.notEqual(namedKey, key);
    await other.run('start');
    assert.match(other.notifications.at(-1).message, /in use/);
    await owner.run('stop');
    await owner.manage(['work-replaced', ''], [1, 0], 'Save');
    await other.run('start');
    await other.run('copyKey');
    assert.equal(await clipboard.readText(), namedKey);
    const namedResponse = await fetch(namedUrl, { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + namedKey } });
    assert.equal(namedResponse.status, 200);
    await namedResponse.text();
    assert.equal(attempts.at(-1), 'Bearer work-replaced');
    await other.run('stop');
    const revision = storedProfiles()[0];
    shared.set(revision, '{}');
    await owner.run('start');
    assert.equal(await listening(port), false);
    assert.match(owner.notifications.at(-1).message, /Cannot load endpoint work/);
    await owner.manage([], [1, 0], 'Remove');
    assert.equal(storedProfiles().length, 0);
    assert.doesNotMatch(JSON.stringify([owner.logs, other.logs]), /work-replaced|work-new|work-one/);

    await set('upstreamUrl', 17);
    const malformed = windowFixture('auditMalformed', 'Configure');
    await malformed.run('start');
    assert.deepEqual(malformed.notifications[0], {
      message: 'Enter a full HTTPS upstream endpoint URL.',
      choices: ['Configure'],
    });
    await until(() => malformed.notifications.length === 2);
    assert.deepEqual(malformed.endpointPrompts, ['']);
    assert.equal(config.inspect('upstreamUrl').globalValue, upstreamUrl);
    await set('upstreamUrl', 17);
    shared.set('rateLimitProxy.autoStart', true);
    const failed = windowFixture('auditFailed', 'Disable Automatic Start');
    await until(() => shared.get('rateLimitProxy.autoStart') === false);
    assert.deepEqual(failed.notifications[0], {
      message: 'Enter a full HTTPS upstream endpoint URL.',
      choices: ['Configure', 'Disable Automatic Start'],
    });
    assert.match(failed.notifications.at(-1).message, /Automatic start is disabled/);
    const next = windowFixture('auditNext');
    await next.run('copyEndpoint');
    assert.equal(next.notifications.length, 1);
    assert.match(next.notifications[0].message, /Copied the proxy/);
    assert.equal(await listening(port), false);
  } finally {
    releaseStorage();
    await Promise.all(windows.map(({ extension }) => extension.deactivate()));
    subscriptions.forEach((subscription) => subscription.dispose());
    upstream.close();
    upstream.closeAllConnections();
  }
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension(`${publisher}.${name}`);
  assert.ok(extension);
  await extension.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const name of ['configure', 'manageEndpoints', 'openWaitBudget', 'start', 'stop', 'disableAutoStart', 'cancelPendingRetries', 'copyEndpoint', 'copyKey']) {
    assert.ok(commands.includes('rateLimitProxy.' + name), name);
  }

  const clipboard = vscode.env.clipboard;
  const original = await clipboard.readText();
  const config = vscode.workspace.getConfiguration('rateLimitProxy');
  assert.equal(config.inspect('streamIdleSeconds')?.defaultValue, 300);
  assert.equal(config.inspect('waitBudgetSeconds')?.defaultValue, 80);
  assert.equal(extension.packageJSON.contributes.configuration.properties['rateLimitProxy.waitBudgetSeconds'].scope, 'application');
  await vscode.commands.executeCommand('rateLimitProxy.openWaitBudget');
  try {
    await vscode.commands.executeCommand('rateLimitProxy.start');
    assert.equal(await listening(17861), false, 'a clean profile with no provider credential must not bind');
    await configuredHost(config, clipboard);
  } finally {
    await clipboard.writeText(original);
  }
  console.log('Extension-host smoke passed: setup, authenticated proxy, wait budget and owner-only commands.');
};
