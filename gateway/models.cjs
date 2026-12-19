'use strict';
const { basename } = require('node:path');
const { parseTree } = require('#gateway-jsonc');
const { pathFor } = require('../out/proxy');

function check(ok) {
  if (!ok) throw new Error('Unsupported Gateway configuration');
}

// Work with JSONC token offsets. Never serialize an entire provider or model.
function fields(node) {
  check(node?.type === 'object');
  const result = Object.create(null);
  for (const property of node.children) {
    const [key, value] = property.children;
    check(!Object.hasOwn(result, key.value));
    result[key.value] = value;
  }
  return result;
}

function plan(text, routes) {
  const errors = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  check(!errors.length && root?.type === 'array');
  const providers = root.children.map(fields);
  const edits = [];
  for (const [id, url] of routes) {
    const matches = providers.filter(p => p.name?.value === 'AI Gateway (' + id + ')');
    if (!matches.length) continue;
    check(matches.length === 1);
    const [provider] = matches;
    check(provider.vendor?.value === 'customendpoint' && provider.apiType?.value === 'chat-completions');
    const secret = provider.apiKey?.value;
    check(/^\$\{input:chat\.lm\.secret\.[\w.-]+\}$/.test(secret));
    check(providers.filter(p => p.apiKey?.value === secret).length === 1);
    check(provider.models?.type === 'array' && provider.models.children.length > 0);
    for (const model of provider.models.children) {
      const entry = fields(model);
      check(typeof entry.id?.value === 'string' && entry.id.value.trim());
      check(!entry.apiType || entry.apiType.value === 'chat-completions');
      const token = entry.url;
      check(token?.type === 'string');
      const old = new URL(token.value);
      check(old.port && token.value === 'http://127.0.0.1:' + old.port + pathFor(id));
      if (token.value !== url) {
        edits.push({ id, offset: token.offset, length: token.length, replacement: JSON.stringify(url) });
      }
    }
  }
  return edits;
}

async function refreshUrls(vscode, routes, current) {
  const { window } = vscode;
  const editor = window.activeTextEditor;
  const doc = editor?.document;
  if (!doc || doc.uri.scheme !== 'file' || basename(doc.uri.fsPath) !== 'chatLanguageModels.json') {
    return window.showInformationMessage('Open your local chatLanguageModels.json in the active editor first.');
  }
  const version = doc.version;
  try {
    const edits = plan(doc.getText(), routes);
    if (!edits.length) return window.showInformationMessage('No Gateway URLs to refresh. Check provider names and active profiles.');
    const summary = [...new Set(edits.map(e => e.id))].map(id => routes.get(id)).join('\n');
    const choice = await window.showWarningMessage(
      'Replace ' + edits.length + ' model URL(s) in the active chatLanguageModels.json? Auto Save may save the edit. Update local keys separately.',
      { modal: true, detail: summary }, 'Refresh URLs');
    if (choice !== 'Refresh URLs') return;
    check(current() && window.activeTextEditor === editor && editor.document === doc && !doc.isClosed && doc.version === version);
    check(await editor.edit(builder => {
      for (const edit of edits) {
        const { offset, length, replacement } = edit;
        builder.replace(new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + length)), replacement);
      }
    }));
    void window.showInformationMessage('Gateway URLs updated. Review and save, then update each local key in Manage Language Models.');
  } catch {
    void window.showErrorMessage('Cannot refresh Gateway URLs. Check JSONC, provider names, secret inputs, local routes and editor changes.');
  }
}

module.exports = { plan, refreshUrls };
