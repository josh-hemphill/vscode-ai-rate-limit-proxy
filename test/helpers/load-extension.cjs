const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { compileFunction } = require('node:vm');

// Load the built entry point with fixture VS Code services and the real proxy.
module.exports = function loadExtension(vscode) {
  const filename = path.resolve(__dirname, '../../out/extension.js');
  const requireFromExtension = createRequire(filename);
  const exports = {};
  const load = compileFunction(readFileSync(filename, 'utf8'), ['require', 'exports'], { filename });
  load((name) => name === 'vscode' ? vscode : requireFromExtension(name), exports);
  return exports;
};
