import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { defaultStreamIdleSeconds, validateStreamIdleSeconds, defaultWaitBudgetSeconds, loopback, route, startProxy, upstreamHeader, validateUpstream, validateWaitBudgetSeconds } from './proxy';
import { describeProxyEvent } from './logging';
import type { ProxyConfig, ProxyEvent, RunningProxy } from './proxy';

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

async function configure(context: vscode.ExtensionContext): Promise<void> {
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
  await configuration().update('upstreamAuth', auth.value, vscode.ConfigurationTarget.Global);
  await configuration().update('upstreamUrl', endpoint, vscode.ConfigurationTarget.Global);
  await context.secrets.store(storedUpstreamKey, JSON.stringify({ upstream: endpoint, key: value }));
  void vscode.window.showInformationMessage(
    'AI Rate Limit Proxy saved. Review the provider’s retry rules, then start or restart the proxy.',
    'Open Retry Settings',
  ).then((choice) => {
    if (choice) return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:' + context.extension.id);
    return undefined;
  });
}

let deactivateProxy: (() => Thenable<unknown>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('AI Rate Limit Proxy', { log: true });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.name = 'AI Rate Limit Proxy';
  status.command = namespace + '.showOutput';
  context.subscriptions.push(output, status);

  let running: { proxy: RunningProxy; localKey: string } | undefined;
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
    if (event.kind === 'cooldown') {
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
    const upstreamUrl = userSetting<unknown>('upstreamUrl');
    if (typeof upstreamUrl === 'string' && !upstreamUrl.trim()) {
      throw new SetupError('Run AI Rate Limit Proxy: Configure to set up the upstream endpoint.', true);
    }
    const endpoint = parseUrl(upstreamUrl, true).href;
    const credential = await getCredential(context.secrets);
    if (!credential || credential.upstream !== endpoint) throw new SetupError('Run AI Rate Limit Proxy: Configure to store the key for this endpoint.', true);
    const auth = userSetting<ProxyConfig['auth']>('upstreamAuth');
    if (!authChoices.some((choice) => choice.value === auth)) throw new SetupError('Select an upstream authentication mode.');
    const retry = readRetryPolicy();
    const port = configuredPort();
    const waitBudgetSeconds = configuredWaitBudget();
    let streamIdleSeconds: number;
    try {
      streamIdleSeconds = validateStreamIdleSeconds(userSetting('streamIdleSeconds') ?? defaultStreamIdleSeconds);
    } catch (error) {
      throw new SetupError(`Check rateLimitProxy.streamIdleSeconds in User Settings. ${(error as Error).message}`);
    }
    const savedKey = await context.secrets.get(storedLocalKey);
    const key = savedKey || randomBytes(32).toString('base64url');
    let proxy: RunningProxy;
    try {
      proxy = await startProxy({ port, upstream: endpoint, auth, upstreamKey: credential.key, localKey: key, retry, waitBudgetSeconds, streamIdleSeconds }, { onEvent: report });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        throw new SetupError(`Proxy port ${port} is in use. Stop the other listener or change the port and Custom Endpoint URL.`);
      }
      throw error;
    }
    // Only persist a new key after acquiring the listener.
    if (!savedKey) {
      try {
        await context.secrets.store(storedLocalKey, key);
      } catch (error) {
        await proxy.stop();
        throw error;
      }
    }
    running = { proxy, localKey: key };
    output.info(`Listening on ${proxy.endpoint}.`);
    if (!retry.transientCodes.length && !retry.trustHeaderOnly429 && !retry.trustJsonSeconds429) {
      output.info('No provider retry rule configured. Upstream 429 responses are passed through.');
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
    const message = error instanceof SetupError ? error.message : fallback;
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

  register('openWaitBudget', async () => {
    await vscode.commands.executeCommand('workbench.action.openSettings', '@id:rateLimitProxy.waitBudgetSeconds');
  });
  register('configure', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    await configure(context);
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
    const count = running.proxy.cancelPendingRetries();
    const message = count
      ? `Cancelled ${count} pending proxy ${count === 1 ? 'retry' : 'retries'}.`
      : 'No proxy retries are waiting.';
    inform(message);
  });
  register('copyEndpoint', async () => {
    const url = running?.proxy.endpoint ?? `http://${loopback}:${configuredPort()}${route}`;
    await vscode.env.clipboard.writeText(url);
    void vscode.window.showInformationMessage('Copied the proxy’s local endpoint.');
  });
  register('copyKey', async () => {
    if (!usableDesktop()) throw new SetupError('Use a trusted local desktop VS Code workspace.');
    if (!running) throw new SetupError('Run Copy Local API Key in the window running the proxy. If the proxy is stopped, run Start first.');
    await vscode.env.clipboard.writeText(running.localKey);
    void vscode.window.showInformationMessage(`Copied the local key. Use it only in the proxy’s Custom Endpoint configuration.`);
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
