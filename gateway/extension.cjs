'use strict';
const vscode = require('vscode');
const { randomBytes } = require('node:crypto');
const { pathFor, validateUpstream } = require('../out/proxy');
const { inspector, render } = require('./inspector.cjs');
const { startGateway } = require('./server.cjs');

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
  register('start', async () => {
    if (session) return inspect();
    const profiles = [];
    for (const id of ['native', 'xml']) {
      const upstream = await vscode.window.showInputBox({ prompt: id + ' · Full HTTPS chat completions URL' });
      if (!upstream) return;
      const url = validateUpstream(upstream);
      if (url.search) throw new Error();
      const key = await vscode.window.showInputBox({ prompt: id + ' · Bearer key for ' + url.origin, password: true });
      if (!key) return;
      const code = await vscode.window.showInputBox({ prompt: id + ' · Verified pre-generation 429 code (blank disables replay)' });
      if (code === undefined) return;
      profiles.push({ id, upstream, keys: [key], localKey: randomBytes(32).toString('hex'), auth: 'bearer',
        retry: { transientCodes: code.trim() ? [code.trim()] : [], terminalCodes: [], jsonSecondsPath: [],
          trustHeaderOnly429: false, trustJsonSeconds429: false } });
    }
    if (disposed) return;
    trace = inspector(refresh);
    refresh();
    const proxy = await startGateway(profiles, trace);
    if (disposed) return proxy.stop();
    session = { proxy, profiles };
    inspect();
  });
  register('copy', async () => {
    if (!session) return vscode.window.showInformationMessage('Start Gateway first.');
    const choice = await vscode.window.showQuickPick(['native URL', 'native local key', 'xml URL', 'xml local key']);
    if (!choice || !session) return;
    const profile = session.profiles.find(p => choice.startsWith(p.id));
    await vscode.env.clipboard.writeText(choice.endsWith('URL')
      ? new URL(session.proxy.endpoint).origin + pathFor(profile.id) : profile.localKey);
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
