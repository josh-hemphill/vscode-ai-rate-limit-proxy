'use strict';
const vscode = require('vscode');
const { randomBytes } = require('node:crypto');
const { pathFor, validateUpstream } = require('../out/proxy');
const { inspector, render } = require('./inspector.cjs');
const { startGateway } = require('./server.cjs');

const { localBinder } = require('./llama.cjs');

let session;
let disposed = false;
async function stop() {
  const current = session;
  session = undefined;
  if (current) await current.proxy.stop();
}

exports.activate = context => {
  let panel, timer;
  const refresh = () => {
    if (panel && !timer) timer = setTimeout(() => {
      timer = undefined;
      if (panel) panel.webview.html = render(trace.snapshot());
    }, 150);
  };
  let trace = inspector(refresh);
  function inspect() {
    if (panel) return panel.reveal();
    panel = vscode.window.createWebviewPanel('aiGateway.requests', 'Gateway requests',
      vscode.ViewColumn.Beside, { enableScripts: false, localResourceRoots: [] });
    panel.onDidDispose(() => { panel = undefined; trace.clear(); });
    refresh();
  }
  let queue = Promise.resolve();
  function register(name, action) {
    context.subscriptions.push(vscode.commands.registerCommand('aiGateway.' + name, () => {
      queue = queue.then(async () => {
        if (disposed) return;
        if (!vscode.workspace.isTrusted || vscode.env.remoteName || vscode.env.uiKind !== vscode.UIKind.Desktop) {
          throw new Error();
        }
        await action();
      }).catch(() => { void vscode.window.showErrorMessage('Gateway unavailable. Check local trust, HTTPS URLs and distinct profile credentials.'); });
      return queue;
    }));
  }
  async function start(withBinder) {
    if (session) {
      if (withBinder && !session.profiles.some(p => p.id === 'bind')) {
        void vscode.window.showInformationMessage('Stop Gateway before enabling local binding.');
      }
      return inspect();
    }
    let binder;
    if (withBinder) {
      if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error();
      const consent = await vscode.window.showWarningMessage(
        'The remote provider receives conversation text and action results. The local model sees generated plans and tools. Review every proposed call before execution.',
        { modal: true }, 'Enable binding');
      if (consent !== 'Enable binding') return;
      const pick = async title => (await vscode.window.showOpenDialog({
        title, canSelectMany: false, canSelectFolders: false, canSelectFiles: true,
      }))?.[0];
      const archive = await pick('Select llama.cpp b9283 Ubuntu x64 CPU archive (.tar.gz)');
      if (archive?.scheme !== 'file') return;
      const model = await pick('Select a trusted local GGUF instruction model');
      if (model?.scheme !== 'file') return;
      binder = localBinder(archive.fsPath, model.fsPath);
    }
    const profiles = [];
    for (const id of binder ? ['native', 'xml', 'bind'] : ['native', 'xml']) {
      const upstream = await vscode.window.showInputBox({ prompt: id + ' · Full HTTPS chat completions URL' });
      if (!upstream) return;
      const url = validateUpstream(upstream);
      if (url.search) throw new Error();
      const key = await vscode.window.showInputBox({ prompt: id + ' · Bearer key for ' + url.origin, password: true });
      if (!key) return;
      const second = await vscode.window.showInputBox({
        prompt: id + ' · Optional second interchangeable bearer key for ' + url.origin + ' (blank for single key)',
        password: true,
      });
      if (second === undefined) return;
      if (second) {
        const consent = await vscode.window.showWarningMessage(
          id + ' · Both keys can receive conversations at ' + url.origin +
          '. Only if you configure a verified 429 code may Gateway retry the same request immediately on the other key. Use only authorized keys with equivalent access and separate quotas, never to bypass shared limits.',
          { modal: true }, 'Enable sticky failover');
        if (consent !== 'Enable sticky failover') return;
      }
      const code = await vscode.window.showInputBox({ prompt: id + ' · Verified pre-generation 429 code (blank disables replay)' });
      if (code === undefined) return;
      profiles.push({ id, upstream, keys: second ? [key, second] : [key], strategy: 'sticky', allowKeyFailover: !!second && !!code.trim(),
        localKey: randomBytes(32).toString('hex'), auth: 'bearer',
        retry: { transientCodes: code.trim() ? [code.trim()] : [], terminalCodes: [], jsonSecondsPath: [],
          trustHeaderOnly429: false, trustJsonSeconds429: false } });
    }
    if (disposed) return;
    trace = inspector(refresh);
    refresh();
    const proxy = await startGateway(profiles, trace, { binder });
    if (disposed) return proxy.stop();
    session = { proxy, profiles };
    inspect();
  }
  register('start', () => start(false));
  register('startWithBinding', () => start(true));
  register('copy', async () => {
    if (!session) return vscode.window.showInformationMessage('Start Gateway first.');
    const choice = await vscode.window.showQuickPick(session.profiles.flatMap(({ id }) => [id + ' URL', id + ' local key']));
    if (!choice || !session) return;
    const profile = session.profiles.find(p => choice.startsWith(p.id));
    await vscode.env.clipboard.writeText(choice.endsWith('URL')
      ? new URL(session.proxy.endpoint).origin + pathFor(profile.id) : profile.localKey);
  });
  register('refreshUrls', async () => {
    if (!session) return vscode.window.showInformationMessage('Start Gateway first.');
    const active = session;
    const origin = new URL(active.proxy.endpoint).origin;
    const routes = new Map(active.profiles.map(({ id }) => [id, origin + pathFor(id)]));
    await require('./models.cjs').refreshUrls(vscode, routes, () => !disposed && session === active &&
      vscode.workspace.isTrusted && !vscode.env.remoteName && vscode.env.uiKind === vscode.UIKind.Desktop);
  });
  register('stop', stop);
  register('inspect', inspect);
  register('clear', () => trace.clear());
  context.subscriptions.push({ dispose() {
    disposed = true;
    panel?.dispose();
    clearTimeout(timer);
    trace.clear();
  } });
};
exports.deactivate = () => { disposed = true; return stop(); };
