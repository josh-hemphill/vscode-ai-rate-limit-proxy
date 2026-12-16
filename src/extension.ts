import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { defaultStreamIdleSeconds, validateStreamIdleSeconds, defaultWaitBudgetSeconds, loopback, pathFor, validId, startListener, validateEndpoints, upstreamHeader, validateUpstream, validateWaitBudgetSeconds } from './proxy';
import { describeProxyEvent } from './logging';
import { ProfileError, ProfileStore, passThrough } from './profiles';
import type { Profile } from './profiles';
import type { Strategy, Endpoint, ProxyConfig, ProxyEvent, RunningProxy } from './proxy';

const namespace = 'rateLimitProxy';
const storedUpstreamKey = 'rateLimitProxy.upstreamCredential';
const storedLocalKey = 'rateLimitProxy.localKey';
const autoStartKey = 'rateLimitProxy.autoStart';

class SetupError extends Error {
  constructor(message: string, readonly offerConfigure = false) {
    super(message);
  }
}

class WaitBudgetError extends SetupError {}

function configuration() {
  return vscode.workspace.getConfiguration(namespace);
}

function userSetting<T>(name: string): T {
  const values = configuration().inspect<T>(name);
  return (values?.globalValue ?? values?.defaultValue) as T;
}

function usableDesktop(): boolean {
  return vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName && vscode.workspace.isTrusted;
}

function configuredPort(): number {
  const port = userSetting<number>('port');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new SetupError('Set an integer proxy port from 1024 to 65535.');
  return port;
}

function configuredWaitBudget(): number {
  try {
    return validateWaitBudgetSeconds(userSetting<unknown>('waitBudgetSeconds') ?? defaultWaitBudgetSeconds);
  } catch (error) {
    throw new WaitBudgetError(`Check rateLimitProxy.waitBudgetSeconds in User Settings. ${(error as Error).message}`);
  }
}

function parseUrl(value: unknown, offerConfigure = false): URL {
  if (typeof value !== 'string') throw new SetupError('Enter a full HTTPS upstream endpoint URL.', offerConfigure);
  try {
    return validateUpstream(value);
  } catch (error) {
    throw new SetupError((error as Error).message, offerConfigure);
  }
}

function configuredCodes(setting: string): string[] {
  const codes = userSetting<unknown>(setting);
  if (!Array.isArray(codes) || codes.some((code) => typeof code !== 'string' || !code.trim())) {
    throw new SetupError(`Review the proxy’s ${setting} setting. Use exact, nonempty strings.`);
  }
  return codes;
}

function readRetryPolicy(): ProxyConfig['retry'] {
  const path = userSetting<string>('jsonSecondsPath');
  if (typeof path !== 'string' || (path && !/^[\w-]+(?:\.[\w-]+)*$/.test(path))) {
    throw new SetupError('Enter the exact dot-separated JSON seconds field in proxy settings.');
  }
  const trustJsonSeconds429 = userSetting<boolean>('trustJsonSeconds429') === true;
  if (trustJsonSeconds429 && !path) throw new SetupError('Set a JSON seconds field before trusting JSON-only 429s.');
  return {
    transientCodes: configuredCodes('transientCodes'),
    terminalCodes: configuredCodes('terminalCodes'),
    jsonSecondsPath: path ? path.split('.') : [],
    trustHeaderOnly429: userSetting<boolean>('trustHeaderOnly429') === true,
    trustJsonSeconds429,
  };
}

interface StoredCredential { upstream: string; key: string }

async function getCredential(secrets: vscode.SecretStorage): Promise<StoredCredential | undefined> {
  const raw = await secrets.get(storedUpstreamKey);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.upstream === 'string' && typeof parsed.key === 'string') return parsed;
  } catch {
    // Run Configure again if the stored value is damaged.
  }
  return undefined;
}

const authChoices = [
  { label: 'Authorization: Bearer', value: 'bearer' },
  { label: 'api-key', value: 'api-key' },
  { label: 'x-api-key', value: 'x-api-key' },
] as const;

async function configure(context: vscode.ExtensionContext, store: ProfileStore): Promise<void> {
  const current = userSetting<unknown>('upstreamUrl');
  const entered = await vscode.window.showInputBox({
    title: 'AI Rate Limit Proxy · Upstream HTTPS URL',
    prompt: 'Enter the full OpenAI-compatible Chat Completions URL.',
    value: typeof current === 'string' ? current : '',
    placeHolder: 'https://provider.example/v1/chat/completions',
    ignoreFocusOut: true,
    validateInput: (text) => {
      try {
        parseUrl(text);
        return undefined;
      } catch (error) {
        return (error as SetupError).message;
      }
    },
  });
  if (entered === undefined) return;
  const endpoint = parseUrl(entered).href;
  const auth = await vscode.window.showQuickPick(authChoices, {
    title: 'AI Rate Limit Proxy · Upstream Authentication', ignoreFocusOut: true,
  });
  if (!auth) return;

  const credential = await getCredential(context.secrets);
  const reuse = credential?.upstream === endpoint;
  const key = await vscode.window.showInputBox({
    title: 'AI Rate Limit Proxy · Upstream API Key',
    prompt: reuse ? 'Enter a new key, or leave empty to keep the key for this endpoint.' : 'Enter the API key for this upstream.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (text) => {
      try {
        upstreamHeader(auth.value, text || (reuse ? credential.key : ''));
        return undefined;
      } catch {
        return 'Enter a nonempty API key without spaces.';
      }
    },
  });
  if (key === undefined) return;
  const value = key || (reuse ? credential.key : '');
  upstreamHeader(auth.value, value);
  await store.withSnapshot(async profiles => {
    const conflict = profiles.find(profile => profile.upstream === endpoint && profile.keys.includes(value));
    if (conflict) {
      throw new SetupError(`This URL and provider key already belong to ${conflict.id}. Use a different key or change that endpoint in Manage Endpoints. No changes saved.`);
    }
    await configuration().update('upstreamAuth', auth.value, vscode.ConfigurationTarget.Global);
    await configuration().update('upstreamUrl', endpoint, vscode.ConfigurationTarget.Global);
    await context.secrets.store(storedUpstreamKey, JSON.stringify({ upstream: endpoint, key: value }));
  });
  void vscode.window.showInformationMessage(
    'AI Rate Limit Proxy saved. Review the provider’s retry rules, then start or restart the proxy.',
    'Open Retry Settings',
  ).then((choice) => {
    if (choice) return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + context.extension.id);
    return undefined;
  });
}

const newKey = () => randomBytes(32).toString('base64url');
const nameOf = (endpoint: Endpoint) => endpoint.id ?? 'default';
const localUrl = (port: number, id?: string) => `http://${loopback}:${port}${pathFor(id)}`;

async function defaultEndpoint(context: vscode.ExtensionContext, localKey: string): Promise<Endpoint | undefined> {
  const raw = userSetting<unknown>('upstreamUrl');
  if (typeof raw === 'string' && !raw.trim()) return undefined;
  const upstream = parseUrl(raw, true).href;
  const credential = await getCredential(context.secrets);
  if (!credential || credential.upstream !== upstream) {
    throw new SetupError('Run AI Rate Limit Proxy: Configure to store the key for this endpoint.', true);
  }
  const auth = userSetting<ProxyConfig['auth']>('upstreamAuth');
  if (!authChoices.some(choice => choice.value === auth)) throw new SetupError('Select an upstream authentication mode.');
  return { upstream, auth, localKey, keys: [credential.key], retry: readRetryPolicy() };
}

const strategies = [
  { label: 'Sticky conversations', value: 'sticky', description: 'Default · Keep each chat on one available key' },
  { label: 'Round robin', value: 'roundRobin', description: 'Rotate requests across available keys' },
] as const;

async function chooseStrategy(current: Strategy = 'sticky'): Promise<Strategy | undefined> {
  const options = [...strategies].sort((a, b) => Number(b.value === current) - Number(a.value === current));
  const choice = await vscode.window.showQuickPick(options, {
    title: 'Balancing Strategy · Both skip keys in cooldown', ignoreFocusOut: true,
    placeHolder: 'Sticky uses a local conversation hint when available.',
  });
  return choice?.value;
}

function hasRetry(policy: Endpoint['retry']): boolean {
  return !!(policy.transientCodes.length || policy.trustHeaderOnly429 || policy.trustJsonSeconds429);
}

function routingSummary(endpoint: Endpoint): string {
  const multi = endpoint.keys.length > 1;
  const sticky = endpoint.strategy !== 'roundRobin';
  const strategy = multi ? (sticky ? 'Sticky conversations' : 'Round robin') : 'Single key';
  if (!hasRetry(endpoint.retry)) return strategy + ' · 429s pass through. No cooldown or replay.';
  if (!multi || !sticky) return strategy + ' · Same-key retry only.';
  return strategy + (endpoint.allowKeyFailover
    ? ' · Verified 429s can retry once on another key.'
    : ' · Same-key retry only. Use Change Retry Policy to authorize key failover.');
}

async function choosePolicy(canFailOver: boolean): Promise<Pick<Endpoint, 'retry' | 'allowKeyFailover'> | undefined> {
  const choice = await vscode.window.showQuickPick(['Pass through 429s', 'Review and copy current retry settings'], {
    title: 'Retry and cooldown policy for this endpoint', ignoreFocusOut: true,
  });
  if (!choice) return;
  if (choice === 'Pass through 429s') return { retry: passThrough, allowKeyFailover: false };
  const retry = readRetryPolicy();
  if (!hasRetry(retry)) throw new SetupError('Set a transient code or trusted delay in User Settings before copying retry rules.');
  const failover = 'Copy & Allow Failover';
  const actions = canFailOver ? ['Same Key Only', failover] : ['Copy Rules'];
  const guidance = canFailOver
    ? 'Allow failover only if the provider documents these signals as key-specific and permits retrying with another interchangeable key. Otherwise choose Same Key Only.'
    : 'Retries stay on the original key.';
  const action = await vscode.window.showWarningMessage(
    'Copy these rules only if this provider guarantees rejection before generation.',
    { modal: true, detail: guidance + '\n\n' + JSON.stringify(retry, null, 2) }, ...actions,
  );
  if (action && actions.includes(action)) return { retry, allowKeyFailover: action === failover };
  return;
}

async function enterKeys(id: string): Promise<string[] | undefined> {
  const keys: string[] = [];
  while (keys.length < 8) {
    const value = await vscode.window.showInputBox({
      title: `${id} · Provider key ${keys.length + 1} of up to 8`,
      prompt: keys.length ? 'Press Enter with an empty field to finish. Use interchangeable keys with independent limits.'
        : 'Enter a provider key. You can add more keys for balancing on the next step.',
      password: true, ignoreFocusOut: true,
      validateInput: text => {
        if (!text && keys.length) return;
        if (keys.includes(text)) return 'That key is already in this pool.';
        if (!/^[!-~]+$/.test(text)) return 'Enter a nonempty API key without spaces.';
        return;
      },
    });
    if (value === undefined) return;
    if (!value) break;
    keys.push(value);
  }
  return keys;
}

async function addProfile(entries: Map<string, string>): Promise<Profile | undefined> {
  const id = await vscode.window.showInputBox({
    title: 'Add Endpoint · Public name for the local URL and logs', ignoreFocusOut: true,
    prompt: 'Use a short name such as work or personal. Do not include secrets.',
    validateInput: text => !validId(text) ? 'Use 1–32 lowercase letters, digits or hyphens. Start with a letter. “default” is reserved.'
      : entries.has(text) ? 'That name is already in use.' : undefined,
  });
  if (!id) return;
  const url = await vscode.window.showInputBox({
    title: `${id} · Full HTTPS Chat Completions URL`, ignoreFocusOut: true,
    prompt: 'Use only routing parameters in the URL. Enter credentials separately.',
    validateInput: text => {
      try { parseUrl(text); return; } catch (error) { return (error as Error).message; }
    },
  });
  if (!url) return;
  const auth = await vscode.window.showQuickPick(authChoices, { title: `${id} · Authentication`, ignoreFocusOut: true });
  if (!auth) return;
  const keys = await enterKeys(id);
  if (!keys) return;
  const strategy = keys.length > 1 ? await chooseStrategy() : 'sticky';
  if (!strategy) return;
  const policy = await choosePolicy(keys.length > 1 && strategy === 'sticky');
  if (!policy) return;
  return { id, upstream: parseUrl(url).href, auth: auth.value, localKey: newKey(), keys, strategy, ...policy };
}

async function manageEndpoints(context: vscode.ExtensionContext, store: ProfileStore, running: boolean): Promise<void> {
  const entries = await store.list();
  const options = [...entries.keys()].map(id => ({ label: id, description: 'Inspect or manage', id }));
  if (entries.size < 8) options.unshift({ label: 'Add Endpoint', description: 'New URL or key pool', id: '' });
  const item = await vscode.window.showQuickPick(options, {
    title: 'Manage Endpoints · Use Configure for the default endpoint', ignoreFocusOut: true,
  });
  if (!item) return;
  if (running && !item.id) throw new SetupError('Stop the proxy in this window before adding endpoints.');
  let id = item.id;
  const revision = entries.get(id);
  let next: Profile | undefined;
  let permissionNotice = '';
  if (!revision) {
    next = await addProfile(entries);
    if (!next) return;
    id = next.id;
  } else {
    let current: Profile | undefined;
    try {
      current = await store.read(id, revision);
    } catch (error) {
      if (!(error instanceof ProfileError)) throw error;
    }
    const actions = current ? ['Replace Provider Keys', 'Change Retry Policy', 'Remove Endpoint', 'View Details'] : ['Remove Endpoint'];
    if (current && current.keys.length > 1) actions.push('Change Balancing Strategy');
    const info = current ? `${current.upstream} · ${current.auth} · ${current.keys.length} key(s)\n${routingSummary(current)}\n${JSON.stringify(current.retry, null, 2)}`
      : 'Cannot read credentials. Reload the window before considering removal.';
    if (running) {
      void vscode.window.showInformationMessage(`${id} · Stop before editing`, { modal: true, detail: info });
      return;
    }
    const action = await vscode.window.showQuickPick(actions, {
      title: `Manage · ${id}`, placeHolder: current ? `${current.keys.length} key(s) · ${current.upstream}` : info,
      ignoreFocusOut: true,
    });
    if (action === 'View Details') {
      await vscode.window.showInformationMessage(id, { modal: true, detail: info });
      return;
    }
    if (!action) return;
    if (action === 'Replace Provider Keys' && current) {
      const keys = await enterKeys(id);
      if (!keys) return;
      const strategy = current.keys.length === 1 && keys.length > 1 ? await chooseStrategy(current.strategy) : current.strategy ?? 'sticky';
      if (!strategy) return;
      next = { ...current, keys, strategy, allowKeyFailover: false };
    } else if (action === 'Change Balancing Strategy' && current) {
      const strategy = await chooseStrategy(current.strategy);
      if (!strategy) return;
      next = { ...current, strategy, allowKeyFailover: strategy === 'sticky' && current.allowKeyFailover === true };
    } else if (action === 'Change Retry Policy' && current) {
      const policy = await choosePolicy(current.keys.length > 1 && current.strategy !== 'roundRobin');
      if (!policy) return;
      next = { ...current, ...policy };
    } else if (action !== 'Remove Endpoint') return;
    if (current?.allowKeyFailover && next && !next.allowKeyFailover) {
      permissionNotice = ' Saving clears permission to retry on another key.';
    }
  }
  const verb = next ? 'Save' : 'Remove';
  const detail = next ? `${next.upstream} · ${next.auth} · ${next.keys.length} key(s). ${routingSummary(next)}${permissionNotice}`
    : 'Recreating this endpoint will generate a different local key.';
  const confirmed = await vscode.window.showWarningMessage(`${verb} endpoint ${id}?`, {
    modal: true, detail: detail + ' Other windows keep serving their current configuration until stopped. Stop and start in the owning window.',
  }, verb);
  if (confirmed !== verb) return;
  const cleaned = await store.commit(id, revision, next, () => defaultEndpoint(context, newKey()));
  const message = `${id} ${next ? 'saved' : 'removed'}. Stop any running proxy in its owning window, then Start to apply.`;
  if (cleaned) void vscode.window.showInformationMessage(message);
  else void vscode.window.showWarningMessage(message + ' Old stored credentials could not be deleted. Revoke retired keys with the provider.');
}

let deactivateProxy: (() => Thenable<unknown>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('AI Rate Limit Proxy', { log: true });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.name = 'AI Rate Limit Proxy';
  status.command = namespace + '.showOutput';
  context.subscriptions.push(output, status);

  const store = new ProfileStore(context.globalStorageUri.fsPath, context.secrets);
  let running: { proxy: RunningProxy; endpoints: Endpoint[]; port: number } | undefined;

  async function select(endpoints: Endpoint[], title: string): Promise<Endpoint | undefined> {
    if (endpoints.length === 1) return endpoints[0];
    const item = await vscode.window.showQuickPick(endpoints.map(endpoint => ({
      label: nameOf(endpoint), description: `${endpoint.keys.length} provider key(s)`,
    })), { title });
    return endpoints.find(endpoint => nameOf(endpoint) === item?.label);
  }
  let waitUntil = 0;
  let ticker: NodeJS.Timeout | undefined;
  let queue = Promise.resolve();

  function serialize(task: () => Promise<void>): Promise<void> {
    const next = queue.then(task);
    queue = next.catch(() => { /* A failed command must not prevent later commands. */ });
    return next;
  }

  function updateStatus(): void {
    if (!running) {
      status.hide();
      return;
    }
    const count = running.endpoints.length;
    if (count > 1 || running.endpoints[0].keys.length > 1) {
      status.text = `$(plug) AI Proxy · ${count} endpoint${count > 1 ? 's' : ''}`;
      status.tooltip = 'Open logs for per-key cooldowns and requests.';
      status.show();
      return;
    }
    const seconds = Math.ceil((waitUntil - performance.now()) / 1000);
    status.text = seconds === Infinity ? '$(clock) AI Proxy paused'
      : seconds > 0 ? `$(clock) AI Proxy ${seconds}s` : '$(plug) AI Proxy';
    status.tooltip = seconds === Infinity ? 'Cooldown exceeds the supported range. Stop the proxy to reset it.' : running.proxy.endpoint;
    status.show();
    if (seconds <= 0 || seconds === Infinity) {
      clearInterval(ticker);
      ticker = undefined;
    }
  }

  const warned = new Map<string, number>();
  function report(event: ProxyEvent): void {
    if (event.kind === 'cooldown' && running?.endpoints.length === 1 && running.endpoints[0].keys.length === 1) {
      const wait = event.waitMs;
      waitUntil = Math.max(waitUntil, performance.now() + wait);
      updateStatus();
      if (Number.isFinite(waitUntil)) ticker ??= setInterval(updateStatus, 1000);
    }
    const line = describeProxyEvent(event);
    output.info(line);
    if (event.kind === 'stream-error' || (event.kind === 'complete' && event.completion === 'missing-marker')) {
      const now = performance.now();
      if (now < (warned.get(event.kind) ?? 0)) return;
      warned.set(event.kind, now + 60_000);
      const show = event.kind === 'complete' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
      void show('AI Rate Limit Proxy ' + line, 'Show Logs').then((action) => {
        if (action === 'Show Logs') output.show();
      });
    }
  }

  async function start(): Promise<void> {
    if (running) return;
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    const savedKey = await context.secrets.get(storedLocalKey);
    const legacy = await defaultEndpoint(context, savedKey || newKey());
    const endpoints: Endpoint[] = await store.snapshot();
    if (legacy) endpoints.unshift(legacy);
    if (!endpoints.length) {
      throw new SetupError('Run AI Rate Limit Proxy: Configure to set up the upstream endpoint.', true);
    }
    try {
      validateEndpoints(endpoints);
    } catch {
      throw new SetupError('Check endpoint keys. Use distinct keys for the same upstream URL, including the default endpoint.');
    }
    const port = configuredPort();
    const waitBudgetSeconds = configuredWaitBudget();
    let streamIdleSeconds: number;
    try {
      streamIdleSeconds = validateStreamIdleSeconds(userSetting('streamIdleSeconds') ?? defaultStreamIdleSeconds);
    } catch (error) {
      throw new SetupError(`Check rateLimitProxy.streamIdleSeconds in User Settings. ${(error as Error).message}`);
    }
    let proxy: RunningProxy;
    try {
      proxy = await startListener({ port, waitBudgetSeconds, streamIdleSeconds }, endpoints, { onEvent: report });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        throw new SetupError(`Proxy port ${port} is in use. Stop the other listener or change the port and Custom Endpoint URL.`);
      }
      throw error;
    }
    // Only persist a new key after acquiring the listener.
    if (legacy && !savedKey) {
      try {
        await context.secrets.store(storedLocalKey, legacy.localKey);
      } catch (error) {
        await proxy.stop();
        throw error;
      }
    }
    running = { proxy, endpoints, port };
    for (const endpoint of endpoints) {
      const { id, retry, keys } = endpoint;
      output.info(`Listening on ${localUrl(port, id)} with ${keys.length} provider key(s).`);
      if (keys.length > 1) {
        output.info(`[${id}] ${routingSummary(endpoint)}`);
      } else if (!hasRetry(retry)) {
        output.info(`[${id ?? 'default'}] No provider retry rule configured. Upstream 429 responses are passed through.`);
      }
    }
    updateStatus();
  }

  async function stop(): Promise<void> {
    const proxy = running?.proxy;
    running = undefined;
    waitUntil = 0;
    clearInterval(ticker);
    ticker = undefined;
    status.hide();
    if (proxy) {
      await proxy.stop();
      output.info('Stopped the proxy.');
    }
  }

  function inform(message: string): void {
    output.info(message);
    void vscode.window.showInformationMessage(message);
  }

  function reportSetupError(error: unknown, fallback: string, automatic = false): void {
    const message = error instanceof SetupError || error instanceof ProfileError ? error.message : fallback;
    output.info(message);
    const actions: string[] = [];
    if (error instanceof SetupError && error.offerConfigure) actions.push('Configure');
    if (error instanceof WaitBudgetError) actions.push('Open Wait Budget Settings');
    if (automatic) actions.push('Disable Automatic Start');
    void vscode.window.showErrorMessage(message, ...actions).then((choice) => {
      if (choice === 'Open Wait Budget Settings') return vscode.commands.executeCommand(namespace + '.openWaitBudget');
      if (choice === 'Configure') return vscode.commands.executeCommand(namespace + '.configure');
      if (choice === 'Disable Automatic Start') return vscode.commands.executeCommand(namespace + '.disableAutoStart');
      return undefined;
    });
  }

  function register(command: string, action: () => Promise<void>): void {
    context.subscriptions.push(vscode.commands.registerCommand(namespace + '.' + command, () =>
      serialize(async () => {
        try {
          await action();
        } catch (error) {
          reportSetupError(error, 'AI Rate Limit Proxy could not complete this command.');
        }
      })));
  }

  register('manageEndpoints', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    await manageEndpoints(context, store, !!running);
  });
  register('openWaitBudget', async () => {
    await vscode.commands.executeCommand('workbench.action.openSettings', '@id:rateLimitProxy.waitBudgetSeconds');
  });
  register('configure', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    await configure(context, store);
  });
  register('start', async () => {
    const alreadyRunning = !!running;
    await start();
    await context.globalState.update(autoStartKey, true);
    if (alreadyRunning) {
      inform('The proxy is already running in this window. Automatic start is enabled. Run Stop, then Start to apply settings changes.');
    }
  });
  register('stop', async () => {
    if (!running) {
      const disableHelp = context.globalState.get(autoStartKey) ? ' To turn off automatic start, run AI Rate Limit Proxy: Disable Automatic Start.' : '';
      inform('No proxy is running in this window. To stop a proxy in another window, run Stop there.' + disableHelp);
      return;
    }
    await stop();
    await context.globalState.update(autoStartKey, false);
    void vscode.window.showInformationMessage('Stopped the proxy and disabled automatic start.');
  });
  register('disableAutoStart', async () => {
    await context.globalState.update(autoStartKey, false);
    inform('Automatic start is disabled. Any running proxy keeps listening.');
  });
  register('cancelPendingRetries', async () => {
    if (!running) {
      inform('No proxy is running in this window. To cancel a retry, run this command in the window running the proxy.');
      return;
    }
    const selected = await select(running.endpoints, 'Cancel Pending Retries · Choose endpoint');
    if (!selected) return;
    const count = running.proxy.cancelPendingRetries(selected.id);
    const message = count
      ? `Cancelled ${count} pending proxy ${count === 1 ? 'retry' : 'retries'}.`
      : 'No proxy retries are waiting.';
    inform(message);
  });
  register('copyEndpoint', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    let id: string | undefined;
    if (running) {
      const selected = await select(running.endpoints, 'Copy Local Endpoint');
      if (!selected) return;
      id = selected.id;
    } else {
      const names = [...(await store.list()).keys()];
      if (userSetting('upstreamUrl') || !names.length) names.unshift('default');
      const name = names.length === 1 ? names[0] : await vscode.window.showQuickPick(names, { title: 'Copy Local Endpoint' });
      if (!name) return;
      id = name === 'default' ? undefined : name;
    }
    const url = localUrl(running?.port ?? configuredPort(), id);
    await vscode.env.clipboard.writeText(url);
    void vscode.window.showInformationMessage(`Copied the proxy’s local endpoint for ${id ?? 'default'}.`);
  });
  register('copyKey', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    if (!running) throw new SetupError('Run Copy Local API Key in the window running the proxy. If the proxy is stopped, run Start first.');
    const selected = await select(running.endpoints, 'Copy Local API Key');
    if (!selected) return;
    await vscode.env.clipboard.writeText(selected.localKey);
    void vscode.window.showInformationMessage(`Copied the local key for ${nameOf(selected)}. Use it only in that endpoint’s Custom Endpoint configuration.`);
  });
  register('showOutput', async () => output.show());

  deactivateProxy = () => serialize(stop);
  if (context.globalState.get(autoStartKey) && usableDesktop()) {
    void serialize(start).catch((error) => {
      reportSetupError(error, 'AI Rate Limit Proxy could not start.', true);
    });
  }
}

export function deactivate(): Thenable<unknown> | undefined {
  return deactivateProxy?.();
}
