'use strict';
// Runs extension.js in plain Node against a small stand-in for VS Code: real files, recorded pop-ups, scripted
// answers. It covers what a user meets (which command does what, what a dead end says), not how VS Code draws it;
// test/ui does that in a real VS Code.
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = require('../package.json');
const defaults = Object.assign({}, ...pkg.contributes.configuration.map((g) => g.properties));

// Anything the tests do not care about: callable, any property, never a promise.
const anything = () =>
  new Proxy(function () {}, {
    get: (t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? undefined : anything()),
    apply: () => anything(),
    construct: () => ({}),
  });
const fallback = (o) => new Proxy(o, { get: (t, k) => (k in t ? t[k] : anything()) });
const disposable = () => ({ dispose() {} });

class EventEmitter {
  constructor() {
    this.fns = [];
    this.event = (f) => (this.fns.push(f), disposable());
  }
  fire(v) { this.fns.forEach((f) => f(v)); }
  dispose() {}
}
class Position { constructor(line, character) { Object.assign(this, { line, character }); } }
class Range {
  constructor(a, b, c, d) { [this.start, this.end] = a instanceof Position ? [a, b] : [new Position(a, b), new Position(c, d)]; }
  get isEmpty() { return this.start.line === this.end.line && this.start.character === this.end.character; }
}
class Diagnostic { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } }
class TreeItem { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } }
class MarkdownString { constructor(value) { this.value = value; } }
class ThemeIcon { constructor(id) { this.id = id; } }
const uri = (p) => ({ fsPath: p, scheme: 'file', path: p, toString: () => `file:${p}` });
const Uri = { file: uri, joinPath: (u, ...more) => uri(path.join(u.fsPath, ...more)), parse: (s) => ({ toString: () => s }) };

function document(file, text) {
  const value = text === undefined ? fs.readFileSync(file, 'utf8') : text;
  const lines = value.split('\n');
  return {
    uri: uri(file), fileName: file, isUntitled: false, version: 1, lineCount: lines.length,
    languageId: file.endsWith('.lua') ? 'lua' : file.endsWith('.xml') ? 'xml' : 'plaintext',
    getText: (r) => (r ? lines.slice(r.start.line, r.end.line + 1).join('\n') : value),
    lineAt: (n) => ({ text: lines[n], range: new Range(n, 0, n, lines[n].length) }),
  };
}

// answers: what the user picks, by a part of the pop-up's text (or title), e.g. {'already exists': 'Replace'}.
function start({ folder = true, settings = {}, answers = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devkit-host-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  const commands = {};
  const log = { popups: [], output: [], clipboard: '', panels: [], ran: [] };
  const trees = {};
  const diagnostics = {};
  const memory = () => { const m = { stubsOffered: true, 'ma3.welcomeShown': true }; return { get: (k) => m[k], update: async (k, v) => void (m[k] = v) }; };
  const answer = (text, list) => {
    const key = Object.keys(answers).find((k) => text.includes(k));
    if (key === undefined) return undefined;
    const a = typeof answers[key] === 'function' ? answers[key](list) : answers[key];
    if (!Array.isArray(list) || !list.length || typeof list[0] === 'string') return a;
    return list.find((i) => i.label === a || i.part === a || i.id === a);
  };
  const popup = (kind) => async (msg, ...rest) => {
    const buttons = rest.filter((x) => typeof x === 'string');
    log.popups.push({ kind, msg, buttons, detail: (rest.find((x) => x && typeof x === 'object') || {}).detail });
    return answer(msg, buttons);
  };
  const all = { 'ma3.pluginsPath': path.join(dir, 'library', 'plugins'), 'ma3.ma2.pluginsPath': path.join(dir, 'ma2plugins'), 'ma3.bridge.dir': path.join(dir, 'bridge3'), 'ma3.ma2.bridgeDir': path.join(dir, 'bridge2'), ...settings };
  for (const d of ['library/plugins', 'ma2plugins', 'bridge3', 'bridge2']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const value = (k) => (k in all ? all[k] : (defaults[k] || {}).default);
  const window = {
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: () => disposable(),
    showInformationMessage: popup('info'), showWarningMessage: popup('warning'), showErrorMessage: popup('error'),
    showInputBox: async (o) => { log.popups.push({ kind: 'input', msg: `${o.title || ''} ${o.prompt || ''}` }); return answer(`${o.title || ''} ${o.prompt || ''}`); },
    showQuickPick: async (items, o = {}) => { const list = await items; log.popups.push({ kind: 'pick', msg: `${o.title || ''} ${o.placeHolder || ''}`, items: list }); return answer(`${o.title || ''} ${o.placeHolder || ''}`, list); },
    showOpenDialog: async (o) => { log.popups.push({ kind: 'folder', msg: o.title }); return [uri(ws)]; },
    showTextDocument: async (d) => { const doc = d.getText ? d : document(d.fsPath); vscode.workspace.textDocuments = [doc]; return (window.activeTextEditor = { document: doc, selection: new Range(0, 0, 0, 0), viewColumn: 1 }); },
    withProgress: (o, f) => f({ report() {} }, {}),
    setStatusBarMessage: () => disposable(),
    createOutputChannel: () => ({ appendLine: (l) => log.output.push(l), append() {}, show() {}, dispose() {} }),
    createTreeView: (id, o) => ((trees[id] = o.treeDataProvider), { description: '', dispose() {} }),
    createWebviewPanel: (id, title) => {
      const p = { id, title, posted: [], closed: () => {}, webview: { html: '', postMessage: (m) => p.posted.push(m), onDidReceiveMessage: (f) => ((p.say = f), disposable()) }, onDidDispose: (f) => ((p.closed = f), disposable()), dispose: () => p.closed(), reveal() {} };
      log.panels.push(p);
      return p;
    },
  };
  const vscode = fallback({
    EventEmitter, Position, Range, Diagnostic, TreeItem, MarkdownString, ThemeIcon, Uri,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 }, DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    window: fallback(window),
    env: { clipboard: { writeText: async (t) => void (log.clipboard = t) }, openExternal: async (u) => void (log.opened = String(u)) },
    commands: { registerCommand: (n, f) => ((commands[n] = f), disposable()), executeCommand: async (n, ...a) => { log.ran.push(n); return commands[n] && commands[n](...a); } },
    languages: fallback({ createDiagnosticCollection: (name) => ({ set: (u, d) => (diagnostics[`${name}:${u.fsPath}`] = d), delete: (u) => delete diagnostics[`${name}:${u.fsPath}`], dispose() {} }) }),
    workspace: fallback({
      textDocuments: [],
      workspaceFolders: folder ? [{ uri: uri(ws) }] : undefined,
      saveAll: async () => true,
      findFiles: async () => [],
      getConfiguration: (section) => ({ get: (k) => value(`${section}.${k}`), inspect: (k) => ({ defaultValue: (defaults[`${section}.${k}`] || {}).default, globalValue: all[`${section}.${k}`] }), update: async (k, v) => void (all[`${section}.${k}`] = v) }),
      fs: { stat: async (u) => fs.statSync(u.fsPath), createDirectory: async (u) => fs.mkdirSync(u.fsPath, { recursive: true }), writeFile: async (u, b) => fs.writeFileSync(u.fsPath, b) },
    }),
  });
  // lookups on the proxies must see later changes made to the plain objects
  const load = Module._load;
  Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
  const subscriptions = [];
  try {
    delete require.cache[require.resolve('../extension.js')];
    require('../extension.js').activate({ subscriptions, extensionPath: root, globalStorageUri: uri(path.join(dir, 'storage')), globalState: memory(), workspaceState: memory(), secrets: { get: async () => '' } });
  } finally {
    Module._load = load;
  }
  return {
    dir, ws, log, trees, diagnostics, commands, answers,
    run: (name, ...args) => commands[name](...args),
    open: (file, text) => { if (text !== undefined) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); } return window.showTextDocument(document(file)); },
    said: (re) => log.popups.find((p) => re.test(p.msg)),
    stop: () => { log.panels.forEach((p) => p.dispose()); subscriptions.forEach((s) => s && s.dispose && s.dispose()); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

module.exports = { start };
