'use strict';
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { parseHelpLua } = require('./lib/helpParser');
const { snippetFor, hoverMarkdown, buildIndex, activeCall } = require('./lib/apiModel');
const { findBlockingLoops } = require('./lib/lint');
const { lintRules } = require('./lib/rules');
const { checkManifest, parseManifest } = require('./lib/manifest');
const { SCHEMA, SCHEMA_MA2, schemaFor, rootOf, isMa2, contextAt, valuesFor } = require('./lib/manifestSchema');
const { luaTemplate, xmlTemplate, ma2LuaTemplate, ma2XmlTemplate, validName, xmlText } = require('./lib/templates');
const { defaultPluginsPath, defaultMa2PluginsPath, filesForManifest, findManifest, deploy, reloadLua, reloadLuaMa2, reloadCommands, importCollisions } = require('./lib/deploy');
const { openSession, listen } = require('./lib/telnet');
const { ma3Stubs, ma2Stubs, mergeLuarc } = require('./lib/stubs');
const { pathContext, childrenLua, parseChildren } = require('./lib/objectPath');
const { buildRunLua, parseResults, discoverTests, errorLine } = require('./lib/luaTests');
const { listRemovableDrives, planExport, exportToStick } = require('./lib/usb');
const { ma3ApiLua, parseMa3Api, diffApi, ma2WalkLua, parseMa2Walk, ma2Gaps } = require('./lib/liveApi');
const { workspaceShow } = require('./lib/offlineShow');
const { ma2TreeLua, parseMa2Tree, ma2Address, ma2ShowLua, ma2PathContext, ma2PathEntries } = require('./lib/ma2Objects');
const { sendCommands, oscStatusLua, oscSetupLua, oscDisableLua, parseOscStatus } = require('./lib/osc');
const { BY_PATH, members, memberContext, pathAt, activeCallPath } = require('./lib/ma2Api');
const { detectTarget, detectTargetForFile } = require('./lib/target');
const varFeatures = require('./lib/varFeatures');
const uxFeatures = require('./lib/ux');
const { macroKind, toRaw } = require('./lib/macroFiles');
const objectUsages = require('./lib/objectUsages');
const { zip, planRelease, leftovers, isExtra } = require('./lib/release');
const { splitSettings, compileLua, wrapCompiled } = require('./lib/protect');
const { buildPluginRunLua, TOTAL_S } = require('./lib/pluginRun');
const { formatRun, locate, explain } = require('./lib/friendly');
const { bridgeCommands, connectHtml } = require('./lib/connectPanel');
const { startItems, BEER_URL } = require('./lib/startView');
const { STARTERS } = require('./lib/starters');
const { unquote } = require('./lib/objectTree');
const { stringContext, suggestKeywords, conditionSuggestions, commandHover } = require('./lib/cmdContext');
const { listLua, parseList } = require('./lib/objectTree');
const { offlineChildren, offlineAddressChildren, offlineMa3Path } = require('./lib/offlineTree');
const nodeIndex = require('./lib/nodeIndex');
const props = require('./lib/props');
const enums = require('./lib/enums');
const { showLua, parseShow, showSuggestions } = require('./lib/showCache');
const { enumNamesLua, enumMembersLua, attributeNamesLua, parseNames, parseMembers, enumContext, attributeContext } = require('./lib/liveNames');
const bridge = require('./lib/bridge');
const { defaultBridgeDir, defaultBridgeDirMa2 } = bridge;

const isPathInside = (baseDir, targetPath) => {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
};

const LUA = { language: 'lua' };
const cfg = () => vscode.workspace.getConfiguration('ma3');
// Settings that choose where files are written, or that trigger writes automatically, are honoured only
// from the user's own settings (or the default). Values from a workspace (.vscode/settings.json,
// *.code-workspace, folder settings) are ignored, since an untrusted workspace could otherwise redirect
// deployment to an arbitrary directory or enable deploy-on-save.
const userSetting = (key) => {
  const info = cfg().inspect(key);
  return info && info.globalValue !== undefined ? info.globalValue : info && info.defaultValue;
};
const pluginsFolder = () => userSetting('pluginsPath') || defaultPluginsPath();
const ma2PluginsFolder = () => userSetting('ma2.pluginsPath') || defaultMa2PluginsPath();
// The bridge folder is honoured only from the user's own settings: a workspace-supplied folder could hold
// attacker-planted files or symlinks that the extension host would then read and write.
const bridgeDirFor = (target) => (target === 'ma2' ? userSetting('ma2.bridgeDir') || defaultBridgeDirMa2() : userSetting('bridge.dir') || defaultBridgeDir());

// Which console a Lua document targets (lib/target.js has the order of the signals): the ma3.target
// setting, the manifest that lists the file, the folder it is in, then the API names in the code.
// The manifests of a folder are read once and kept (a workspace scan asks for every Lua file in it): the cache is
// emptied when any .xml file changes and expires after half a minute.
const MANIFEST_TTL_MS = 30000;
const manifestCache = new Map();
function manifestEntries(dir) {
  const hit = manifestCache.get(dir);
  if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.list;
  const list = [];
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.toLowerCase().endsWith('.xml')) continue;
      try {
        const manifest = path.join(dir, entry);
        list.push({ xml: fs.readFileSync(manifest, 'utf8'), names: filesForManifest(manifest).map((f) => path.basename(f).toLowerCase()) });
      } catch (_) {
        /* not a plugin manifest */
      }
    }
  } catch (_) {
    /* no such folder */
  }
  manifestCache.set(dir, { at: Date.now(), list });
  return list;
}
function targetOf(doc) {
  const setting = cfg().get('target');
  if (setting !== 'auto' || doc.isUntitled) return detectTarget(doc.getText(), setting);
  return detectTargetForFile(doc.getText(), setting, doc.fileName, manifestEntries(path.dirname(doc.fileName)));
}
// The same decision for a file that is not open.
function targetOfFile(text, fileName) {
  const setting = cfg().get('target');
  if (setting !== 'auto') return detectTarget(text, setting);
  return detectTargetForFile(text, setting, fileName, manifestEntries(path.dirname(fileName)));
}
const manifestIsMa2 = (manifest) => {
  try {
    return isMa2(fs.readFileSync(manifest, 'utf8'));
  } catch (_) {
    return false;
  }
};

function loadApi(context) {
  const custom = path.join(context.globalStorageUri.fsPath, 'api.json');
  const file = fs.existsSync(custom) ? custom : path.join(context.extensionPath, 'data', 'api.json');
  return buildIndex(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function activate(context) {
  let index = loadApi(context);
  const diagnostics = vscode.languages.createDiagnosticCollection('ma3');
  context.subscriptions.push(diagnostics);
  // a manifest edited, added or removed changes which console its Lua files target
  const xmlWatcher = vscode.workspace.createFileSystemWatcher('**/*.xml');
  context.subscriptions.push(xmlWatcher, xmlWatcher.onDidCreate(() => manifestCache.clear()), xmlWatcher.onDidChange(() => manifestCache.clear()), xmlWatcher.onDidDelete(() => manifestCache.clear()));
  let vars = null; // variable features (lib/varFeatures.js), registered once the console helpers below exist

  // ---- live show contents (cached; refreshed when stale, never when the bridge is down)
  const showCaches = { ma3: { at: 0, data: null, pending: null }, ma2: { at: 0, data: null, pending: null } };
  const SHOW_TTL_MS = 60000;
  function getShow(force, target = 'ma3') {
    const cache = showCaches[target];
    if (!force && Date.now() - cache.at < SHOW_TTL_MS) return Promise.resolve(cache.data);
    if (cache.pending) return cache.pending;
    const dir = bridgeDirFor(target);
    if (!cfg().get('liveCompletion') || !dir || !bridge.status(dir).running) return Promise.resolve(cache.data);
    cache.pending = bridge
      .run(dir, target === 'ma2' ? ma2ShowLua() : showLua(), cfg().get('bridge.timeout'))
      .then((r) => {
        if (r.ok) {
          Object.assign(cache, { at: Date.now(), data: parseShow(r.returns), pending: null });
          // show-aware hints (ma3.lint.showRefs) read the cache, so re-lint the Lua files for this console
          vscode.workspace.textDocuments.filter((d) => d.languageId === 'lua' && targetOf(d) === target).forEach(refresh);
        } else cache.pending = null;
        return cache.data;
      })
      .catch(() => {
        cache.pending = null;
        return cache.data;
      });
    return cache.pending;
  }
  // Enum and attribute names: static per software version or fixture patch, so cached for ten minutes.
  const nameCache = new Map();
  async function liveFetch(key, lua, parse, ttlMs = 600000) {
    const hit = nameCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.data;
    const dir = bridgeDirFor('ma3');
    if (!cfg().get('liveCompletion') || !dir || !bridge.status(dir).running) return hit ? hit.data : [];
    try {
      const r = await bridge.run(dir, lua, cfg().get('bridge.timeout'));
      if (r.ok) {
        const data = parse(r.returns);
        nameCache.set(key, { at: Date.now(), data });
        return data;
      }
    } catch (_) {
      /* bridge went away: serve what we had */
    }
    return hit ? hit.data : [];
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.refreshShow', async () => {
      nameCache.clear();
      const data = await getShow(true, activeTarget());
      const n = data ? Object.values(data).reduce((a, v) => a + v.length, 0) : 0;
      notify(n ? `Loaded ${n} show objects for completion.` : 'No show data (is the LuaBridge plugin running, and ma3.liveCompletion on?).');
    })
  );

  // ---- completion: globals everywhere, object methods after ':'
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      LUA,
      {
        async provideCompletionItems(doc, pos) {
          const before = doc.lineAt(pos).text.slice(0, pos.character);
          if (/--/.test(before)) return [];
          // Property names inside Get()/Set() and the enum values Set() accepts, from the bundled object schema;
          // a literal Root() receiver is asked for its class so the list shrinks to that object's properties.
          const pc = props.propContext(before);
          if (pc && targetOf(doc) === 'ma3') {
            let cls = '';
            if (pc.segments) {
              try {
                cls = await liveFetch(`class:${JSON.stringify(pc.segments)}`, props.pathClassLua(pc.segments), props.parseClass, 30000);
              } catch (_) {
                cls = '';
              }
            }
            if (pc.kind === 'value') {
              return props.valueCandidates(pc.prop, cls).map((v) => {
                const item = new vscode.CompletionItem(v.name, vscode.CompletionItemKind.EnumMember);
                item.detail = `${v.enumName} = ${v.value}`;
                return item;
              });
            }
            return props.nameCandidates(cls).map((p) => {
              const item = new vscode.CompletionItem(p.name, vscode.CompletionItemKind.Property);
              item.detail = `${p.type}${p.readOnly ? ' (read-only)' : ''}`;
              const vals = p.enumName ? props.enumValues(p.enumName).map((v) => v.name).slice(0, 24) : [];
              item.documentation = new vscode.MarkdownString([cls ? `Property of ${cls}.` : `Used by ${p.classes} object class${p.classes === 1 ? '' : 'es'}.`, vals.length ? `Values: ${vals.join(', ')}` : ''].filter(Boolean).join('\n\n'));
              item.sortText = `${p.readOnly ? 1 : 0}${p.name}`;
              return item;
            });
          }
          const mp = targetOf(doc) === 'ma2' ? ma2PathContext(before) : null;
          if (mp) {
            // gma.show.getobj.handle("Root 3.2.|": the numbers and names under that address, from the console.
            let lua;
            try {
              lua = ma2TreeLua(mp.numbers, 300, true);
            } catch (_) {
              return [];
            }
            const target = 'ma2';
            const dir = bridgeDirFor(target);
            const toItems = (entries, note) =>
              entries.map((e) => {
                const item = new vscode.CompletionItem(e.number, vscode.CompletionItemKind.Module);
                item.detail = [e.cls, e.name].filter(Boolean).join(' ') + note;
                item.sortText = e.number.padStart(6, '0');
                item.commitCharacters = ['.'];
                return item;
              });
            // No console: the bundled grandMA2 tree (a sample per class path, so pools list only what was sampled).
            if (!cfg().get('liveCompletion') || !dir || !bridge.status(dir).running) return toItems(offlineAddressChildren(mp.numbers), ' (bundled sample)');
            let parsed;
            try {
              const r = await bridge.run(dir, lua, cfg().get('bridge.timeout'));
              parsed = r.ok ? parseMa2Tree(r.returns) : { items: [] };
            } catch (_) {
              return [];
            }
            return toItems(ma2PathEntries(parsed), '');
          }
          const str = stringContext(before);
          if (str && attributeContext(str) && targetOf(doc) === 'ma3') {
            const names = (await liveFetch('attributes', attributeNamesLua(), parseNames)).map((n) => {
              const item = new vscode.CompletionItem(n, vscode.CompletionItemKind.EnumMember);
              item.detail = 'attribute';
              return item;
            });
            if (!str.inCmd) return names;
            str.attributes = names;
          }
          if (str) {
            if (!str.inCmd) return [];
            const cmdTarget = targetOf(doc);
            // Inside an open grandMA2 [condition]: comparison operators, then the closing bracket.
            const cond = conditionSuggestions(str.text, cmdTarget);
            if (cond) {
              const typed = (/[<>=]*$/.exec(str.text) || [''])[0];
              return cond.map((c) => {
                const item = new vscode.CompletionItem(c.name, vscode.CompletionItemKind.Operator);
                item.documentation = c.doc;
                item.insertText = c.insert;
                item.range = new vscode.Range(pos.line, pos.character - typed.length, pos.line, pos.character);
                item.filterText = typed + c.name;
                return item;
              });
            }
            const partial = (/[^\s]*$/.exec(str.text) || [''])[0];
            const range = new vscode.Range(pos.line, pos.character - partial.length, pos.line, pos.character);
            const items = suggestKeywords(str.text, cmdTarget).map((k) => {
              const item = new vscode.CompletionItem(k.name, k.kind === 'modifier' ? vscode.CompletionItemKind.Operator : vscode.CompletionItemKind.Keyword);
              item.detail = k.kind;
              item.documentation = k.markdown ? new vscode.MarkdownString(k.doc) : k.doc;
              item.range = range;
              item.sortText = `${k.rank}${k.name}`;
              return item;
            });
            // Real object numbers and labels from the running show, when the bridge is up (grandMA3 only).
            if (cmdTarget === 'ma2' && !str.text.trim()) {
              const item = new vscode.CompletionItem('[condition]', vscode.CompletionItemKind.Snippet);
              item.detail = 'run the rest of the line only if true (grandMA2)';
              item.insertText = new vscode.SnippetString('[\\$${1:var}==${2:value}] $0');
              item.sortText = '0';
              item.range = range;
              items.push(item);
            }
            const live = await getShow(false, cmdTarget);
            let offline = false;
            let suggestions = showSuggestions(str.text, live);
            if (!suggestions.length && vars) {
              // No console (or nothing read for this kind): the numbers and names this project already uses.
              suggestions = showSuggestions(str.text, workspaceShow(vars.entries().map((e) => ({ file: e.file, text: e.text, target: e.scan.target }))));
              offline = true;
            }
            for (const o of suggestions) {
              const item = new vscode.CompletionItem(o.no, vscode.CompletionItemKind.Value);
              item.detail = `${o.kind}: ${o.name || '(no name)'}${offline ? ' (used in this project)' : ''}`;
              item.filterText = `${o.no} ${o.name}`;
              item.range = range;
              item.sortText = `0${o.no.padStart(6, '0')}`;
              items.push(item);
            }
            return items.concat(str.attributes || []);
          }
          const en = enumContext(before);
          if (en && targetOf(doc) === 'ma3') {
            if (en.kind === 'enums') {
              return enums.enumNames(await liveFetch('enums', enumNamesLua(), parseNames)).map((n) => new vscode.CompletionItem(n, vscode.CompletionItemKind.Enum));
            }
            return enums.enumMembers(en.name, await liveFetch(`enum:${en.name}`, enumMembersLua(en.name), parseMembers)).map((m) => {
              const item = new vscode.CompletionItem(m.name, vscode.CompletionItemKind.EnumMember);
              item.detail = `Enums.${en.name}.${m.name} = ${m.value}`;
              return item;
            });
          }
          const op = pathContext(before);
          if (op && targetOf(doc) === 'ma3') {
            // Children and properties of the object a literal Root()... path reaches, from the console.
            let lua;
            try {
              lua = childrenLua(op.segments);
            } catch (_) {
              return [];
            }
            let found = await liveFetch(`path:${JSON.stringify(op.segments)}`, lua, parseChildren, 30000);
            // No console: the bundled grandMA3 tree (one sample per class path).
            const offline = !(found.children || found.properties) ? offlineMa3Path(op.segments) : null;
            if (offline) found = offline;
            const items = [];
            for (const n of found.children || []) {
              const item = new vscode.CompletionItem(n, vscode.CompletionItemKind.Module);
              item.detail = offline ? 'child object (bundled sample)' : 'child object';
              item.sortText = `0${n}`;
              items.push(item);
            }
            for (const n of found.properties || []) {
              const item = new vscode.CompletionItem(n, vscode.CompletionItemKind.Property);
              item.detail = offline ? 'property (bundled)' : 'property';
              item.sortText = `1${n}`;
              items.push(item);
            }
            return items;
          }
          const ma2 = memberContext(before);
          if (ma2) {
            return members(ma2.prefix).map((m) => {
              const item = new vscode.CompletionItem(m.name, m.fn ? vscode.CompletionItemKind.Function : vscode.CompletionItemKind.Module);
              if (m.fn) {
                item.detail = m.fn.signature;
                item.documentation = new vscode.MarkdownString(`${m.fn.doc}\n\n_grandMA2 Lua API._`);
                const req = m.fn.params.filter((p) => !p.optional).map((p, i) => `\${${i + 1}:${p.name}}`).join(', ');
                item.insertText = new vscode.SnippetString(`${m.name}(${req})`);
              }
              return item;
            });
          }
          const isMethod = /:\s*[A-Za-z_]*$/.test(before);
          const isMember = /\.\s*[A-Za-z_]*$/.test(before);
          if (isMember) return [];
          if (targetOf(doc) === 'ma2') {
            const g = new vscode.CompletionItem('gma', vscode.CompletionItemKind.Module);
            g.detail = 'grandMA2 Lua API';
            return isMethod ? [] : [g];
          }
          const entries = isMethod ? index.api.object : index.api.global;
          return entries.map((fn) => {
            const item = new vscode.CompletionItem(fn.name, vscode.CompletionItemKind.Function);
            item.detail = fn.signature;
            item.documentation = new vscode.MarkdownString(hoverMarkdown(fn, isMethod ? 'object' : 'global'));
            item.insertText = new vscode.SnippetString(snippetFor(fn, isMethod));
            return item;
          });
        },
      },
      ':',
      '.'
    )
  );

  // ---- plugin manifest (.xml) completion and hover
  const XML = { language: 'xml' };
  const isManifest = (doc) => /<(GMA3|MA)\b/.test(doc.getText()) || doc.getText().trim() === '';
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      XML,
      {
        provideCompletionItems(doc, pos) {
          if (!isManifest(doc)) return [];
          const text = doc.getText();
          const schema = schemaFor(text);
          const ctx = contextAt(doc.getText(new vscode.Range(0, 0, pos.line, pos.character)));
          const range = (n) => new vscode.Range(pos.line, pos.character - n, pos.line, pos.character);
          if (ctx.kind === 'element') {
            // A fresh file offers both roots; once a root exists, only that console's elements.
            const empty = text.trim() === '' || !/<(GMA3|MA)\b/.test(text);
            const names = ctx.parent ? (schema[ctx.parent] || { children: [] }).children : empty ? ['GMA3', 'MA'] : [rootOf(text)];
            return names.map((n) => {
              const spec = schema[n] || SCHEMA_MA2[n] || SCHEMA[n] || {};
              const item = new vscode.CompletionItem(n, vscode.CompletionItemKind.Struct);
              item.documentation = spec.doc;
              item.range = range(ctx.partial.length);
              const body = (spec.snippet || []).map((a, i) => `${a}="\${${i + 1}}"`).join(' ');
              const close = (spec.children || []).length ? `>\n\t$0\n</${n}>` : ' />';
              item.insertText = new vscode.SnippetString(`${n}${body ? ' ' + body : ''}${close}`);
              return item;
            });
          }
          if (ctx.kind === 'attribute' && schema[ctx.element]) {
            return Object.entries(schema[ctx.element].attrs)
              .filter(([a]) => !ctx.used.includes(a))
              .map(([a, d]) => {
                const item = new vscode.CompletionItem(a, vscode.CompletionItemKind.Property);
                item.documentation = d;
                item.range = range(ctx.partial.length);
                item.insertText = new vscode.SnippetString(`${a}="\${1}"`);
                return item;
              });
          }
          if (ctx.kind === 'value') {
            return valuesFor(ctx.element, ctx.attr).map((v) => {
              const item = new vscode.CompletionItem(v, vscode.CompletionItemKind.Value);
              item.range = range(ctx.partial.length);
              return item;
            });
          }
          return [];
        },
      },
      '<',
      ' ',
      '"'
    ),
    vscode.languages.registerHoverProvider(XML, {
      provideHover(doc, pos) {
        if (!isManifest(doc)) return null;
        const range = doc.getWordRangeAtPosition(pos, /[A-Za-z_][\w.-]*/);
        if (!range) return null;
        const word = doc.getText(range);
        const schema = schemaFor(doc.getText());
        const ctx = contextAt(doc.getText(new vscode.Range(0, 0, pos.line, range.end.character)));
        if (ctx.kind === 'element' && schema[word]) return new vscode.Hover(new vscode.MarkdownString(`**<${word}>** ${schema[word].doc}`), range);
        if (ctx.kind === 'attribute' && schema[ctx.element] && schema[ctx.element].attrs[word])
          return new vscode.Hover(new vscode.MarkdownString(`**${word}** ${schema[ctx.element].attrs[word]}`), range);
        return null;
      },
    })
  );

  // ---- hover
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(LUA, {
      async provideHover(doc, pos) {
        const range = doc.getWordRangeAtPosition(pos, /[A-Za-z_]\w*/);
        if (!range) return null;
        const cmdHover = commandHover(doc.lineAt(pos).text, pos.character, targetOf(doc));
        if (cmdHover) return new vscode.Hover(new vscode.MarkdownString(cmdHover.markdown), new vscode.Range(pos.line, cmdHover.start, pos.line, cmdHover.end));
        const pa = targetOf(doc) === 'ma3' ? props.propAt(doc.lineAt(pos).text, pos.character) : null;
        const pinfo = pa && props.ma3Union().get(pa.name);
        if (pinfo) {
          const vals = pinfo.enumName ? props.enumValuesList(pinfo.enumName) : [];
          const md = new vscode.MarkdownString([`**${pinfo.name}** \`${pinfo.type}\`${pinfo.readOnly ? ', read-only' : ''}`, `Used by ${pinfo.classes} object class${pinfo.classes === 1 ? '' : 'es'}.`, vals.length ? `Values: ${vals.join(', ')}` : ''].filter(Boolean).join('\n\n'));
          return new vscode.Hover(md, new vscode.Range(pos.line, pa.start, pos.line, pa.end));
        }
        const ea = targetOf(doc) === 'ma3' ? enums.enumAt(doc.lineAt(pos).text, pos.character) : null;
        // the live console wins, as in completion; the bundle answers when it has nothing
        const enumMd = ea && enums.enumHoverMarkdown(ea.name, ea.member, await liveFetch(`enum:${ea.name}`, enumMembersLua(ea.name), parseMembers));
        if (enumMd) return new vscode.Hover(new vscode.MarkdownString(enumMd), new vscode.Range(pos.line, ea.start, pos.line, ea.end));
        const gmaPath = pathAt(doc.lineAt(pos).text, range.end.character);
        const gmaFn = gmaPath && BY_PATH.get(gmaPath);
        if (gmaFn) {
          const md = new vscode.MarkdownString(['```lua', gmaFn.signature, '```', '', gmaFn.doc, '', '_grandMA2 Lua API._'].join('\n'));
          return new vscode.Hover(md, range);
        }
        const word = doc.getText(range);
        const before = doc.lineAt(pos).text.slice(0, range.start.character);
        const isMethod = /:\s*$/.test(before);
        const fn = isMethod ? index.object.get(word) : index.global.get(word);
        return fn ? new vscode.Hover(new vscode.MarkdownString(hoverMarkdown(fn, isMethod ? 'object' : 'global')), range) : null;
      },
    })
  );

  // ---- signature help
  context.subscriptions.push(
    vscode.languages.registerSignatureHelpProvider(
      LUA,
      {
        provideSignatureHelp(doc, pos) {
          const before = doc.lineAt(pos).text.slice(0, pos.character);
          const gmaCall = activeCallPath(before);
          const gmaFn = gmaCall && BY_PATH.get(gmaCall.path);
          if (gmaFn) {
            const sig = new vscode.SignatureInformation(gmaFn.signature, new vscode.MarkdownString(gmaFn.doc));
            sig.parameters = gmaFn.params.map((p) => new vscode.ParameterInformation(p.optional ? `[${p.name}]` : p.name));
            const help = new vscode.SignatureHelp();
            help.signatures = [sig];
            help.activeSignature = 0;
            help.activeParameter = Math.min(gmaCall.argIndex, Math.max(0, gmaFn.params.length - 1));
            return help;
          }
          const call = activeCall(before);
          if (!call) return null;
          const isMethod = new RegExp(`:\\s*${call.name}\\s*\\(`).test(before);
          const fn = isMethod ? index.object.get(call.name) : index.global.get(call.name);
          if (!fn) return null;
          const sig = new vscode.SignatureInformation(fn.signature, new vscode.MarkdownString(fn.returns ? `Returns ${fn.returns}` : ''));
          sig.parameters = fn.params.map((p) => new vscode.ParameterInformation(p.label));
          const help = new vscode.SignatureHelp();
          help.signatures = [sig];
          help.activeSignature = 0;
          help.activeParameter = Math.min(call.argIndex + (isMethod ? 1 : 0), Math.max(0, fn.params.length - 1));
          return help;
        },
      },
      '(',
      ','
    )
  );

  // ---- diagnostics
  // Every Lua finding with its span and, where there is one, a fix; diagnostics and quick fixes both come from here.
  function lintDoc(doc) {
    const text = doc.getText();
    const target = targetOf(doc);
    const findings = findBlockingLoops(text).map((f) => ({
      line: f.line,
      rule: 'blocking-loop',
      severity: 'warning',
      message: `Loop never yields, breaks or returns; it will freeze the console. Add ${target === 'ma2' ? 'gma.sleep(seconds)' : 'coroutine.yield(seconds)'} or use a timer.`,
      fix: { kind: 'yield', text: target === 'ma2' ? 'gma.sleep(0.1)' : 'coroutine.yield(0.1)' },
    }));
    // show-aware hints use the cached show as it is (lintDoc stays synchronous); a stale or empty cache starts a
    // fetch in the background, at most once per SHOW_TTL_MS, and getShow re-lints when the data arrives
    let show = null;
    if (cfg().get('lint.showRefs')) {
      const cache = showCaches[target] || showCaches.ma3;
      show = cache.data;
      if (Date.now() - cache.at >= SHOW_TTL_MS && !cache.pending && Date.now() - (cache.lintTried || 0) >= SHOW_TTL_MS) {
        cache.lintTried = Date.now();
        getShow(false, target === 'ma2' ? 'ma2' : 'ma3');
      }
    }
    return findings.concat(lintRules(text, index.api, { globals: cfg().get('lint.globals'), grammar: cfg().get('lint.commandGrammar'), frameBudget: cfg().get('lint.frameBudget'), target, show }));
  }
  const findingRange = (doc, f) =>
    f.len ? new vscode.Range(f.line, f.col, f.line, f.col + f.len) : doc.lineAt(Math.min(f.line, doc.lineCount - 1)).range;
  function refresh(doc) {
    if (!cfg().get('diagnostics')) return diagnostics.delete(doc.uri);
    const found = [];
    const lineRange = (line) => doc.lineAt(Math.min(line, doc.lineCount - 1)).range;
    if (doc.languageId === 'lua') {
      const sev = { warning: vscode.DiagnosticSeverity.Warning, hint: vscode.DiagnosticSeverity.Hint };
      for (const f of lintDoc(doc)) {
        const d = new vscode.Diagnostic(findingRange(doc, f), f.message, sev[f.severity]);
        d.code = f.rule;
        found.push(d);
      }
    } else if (doc.fileName.toLowerCase().endsWith('.xml') && !macroKind(doc.fileName, doc.getText())) {
      for (const p of checkManifest(doc.getText(), path.dirname(doc.fileName))) {
        found.push(
          new vscode.Diagnostic(lineRange(p.line), p.message, p.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning)
        );
      }
    }
    if (vars && (doc.languageId === 'lua' || vars.isMacroDoc(doc))) {
      for (const f of vars.findings(doc)) {
        const d = new vscode.Diagnostic(f.range, f.message, f.severity);
        d.code = f.code;
        found.push(d);
      }
    }
    diagnostics.set(doc.uri, found);
  }
  // Quick fixes: the finding that produced a diagnostic is found again by rule and position.
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      LUA,
      {
        provideCodeActions(doc, range, ctx) {
          const actions = [];
          const findings = ctx.diagnostics.length ? lintDoc(doc) : [];
          for (const d of ctx.diagnostics) {
            const f = findings.find((x) => x.rule === d.code && x.line === d.range.start.line && (x.len ? x.col === d.range.start.character : true));
            if (!f || !f.fix) continue;
            const edit = new vscode.WorkspaceEdit();
            let title;
            if (f.fix.kind === 'replace') {
              title = `Replace with "${f.fix.text}"`;
              edit.replace(doc.uri, d.range, f.fix.text);
            } else if (f.fix.kind === 'insert') {
              title = `Insert "${f.fix.text.trim()}"`;
              edit.insert(doc.uri, d.range.start, f.fix.text);
            } else if (f.fix.kind === 'yield') {
              const line = doc.lineAt(f.line);
              if (!/\bdo\s*$/.test(line.text)) continue;
              const indent = /^\s*/.exec(line.text)[0];
              title = `Add ${f.fix.text} to the loop`;
              edit.insert(doc.uri, line.range.end, `\n${indent}    ${f.fix.text}`);
            } else continue;
            const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            action.edit = edit;
            action.diagnostics = [d];
            action.isPreferred = f.fix.kind === 'replace';
            actions.push(action);
          }
          return actions;
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    )
  );
  // ---- frame budget CodeLens (static); ma3.profileFunction is the hook for the live profiler (not built yet)
  const lensChanged = new vscode.EventEmitter();
  const profiles = new Map();
  const { buildProfileLua, parseProfile, formatProfile, lensTitle } = require('./lib/profiler');
  context.subscriptions.push(
    lensChanged,
    vscode.languages.registerCodeLensProvider(LUA, {
      onDidChangeCodeLenses: lensChanged.event,
      provideCodeLenses(doc) {
        if (!cfg().get('codelens.frameBudget')) return [];
        const measured = profiles.get(doc.uri.toString());
        return require('./lib/frameBudget').lenses(doc.getText()).map((l) => {
          // A function the console called during the last profile shows the measured time next to the static count.
          const f = measured && measured.profile.functions.find((x) => x.kind !== 'file' && x.line === l.line + 1);
          const title = f ? lensTitle(f, { name: l.name, heavy: l.heavy, budgetMs: cfg().get('profiler.budgetMs') }) : l.title;
          return new vscode.CodeLens(new vscode.Range(l.line, 0, l.line, 0), { title, command: 'ma3.profileFunction', arguments: [{ uri: doc.uri, name: l.name, line: l.line }] });
        });
      },
    }),
    // Run the active file on the console under the profiler: Timer and HookObjectChange callbacks are timed and
    // sampled for ma3.profiler.seconds, then the numbers replace the static estimate on the CodeLens.
    vscode.commands.registerCommand('ma3.profileFunction', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'lua') return vscode.window.showWarningMessage('Open the Lua file to profile.');
      if (targetOf(editor.document) !== 'ma3') return vscode.window.showWarningMessage('Live profiling needs grandMA3 (Timer and HookObjectChange). The CodeLens shows the static estimate.');
      const dir = bridgeDirFor('ma3');
      if (!dir || !bridge.status(dir).running) return vscode.window.showWarningMessage('Start the LuaBridge on the console to profile.');
      const secs = Math.min(30, Math.max(1, Number(cfg().get('profiler.seconds')) || 3));
      const budgetMs = cfg().get('profiler.budgetMs') || 16;
      const code = buildProfileLua(editor.document.getText(), { durationS: secs });
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Profiling on the console for ${secs} s...` }, async () => {
        try {
          const r = await bridge.run(dir, code, Math.max(cfg().get('bridge.timeout') || 0, (secs + 15) * 1000));
          if (!r.ok) throw new Error(String(r.error).split('\n')[0]);
          const profile = parseProfile(r.returns);
          profiles.set(editor.document.uri.toString(), { profile });
          lensChanged.fire();
          output.show(true);
          output.appendLine(`> profile ${path.basename(editor.document.fileName)} (${secs} s window, ${budgetMs} ms budget)`);
          output.appendLine(formatProfile(profile, { budgetMs, durationS: secs }));
        } catch (err) {
          vscode.window.showErrorMessage(`Profile failed: ${err.message}`);
        }
      });
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ma3')) vscode.workspace.textDocuments.forEach(refresh);
      if (e.affectsConfiguration('ma3.codelens')) lensChanged.fire();
    })
  );
  vscode.workspace.textDocuments.forEach(refresh);
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidChangeTextDocument((e) => refresh(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => diagnostics.delete(d.uri))
  );

  // The way forward when a command needs a plugin and none is open.
  const needPlugin = () => {
    const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
    if (file && /\.lua$/i.test(file)) return offerManifest(file);
    vscode.window.showWarningMessage('Open one of your plugin files first (.lua or .xml).', 'New Plugin').then((pick) => {
      if (pick === 'New Plugin') vscode.commands.executeCommand(lastTarget() === 'ma2' ? 'ma3.newPluginMa2' : 'ma3.newPlugin');
    });
  };

  // ---- deploy
  // Re-imports a deployed plugin into its pool slot and starts it (the reload half of Send Plugin to Console and Start It).
  async function reloadOnConsole(manifest, slot) {
      output.show(true);
      const ma2 = manifestIsMa2(manifest);
      const name = path.basename(manifest, path.extname(manifest));
      // grandMA2 can also be driven over Telnet, which works when the bridge isn't running.
      const via = cfg().get('deployAndRun.via');
      if (ma2 && (via === 'telnet' || (via === 'auto' && !bridge.status(bridgeDirFor('ma2')).running))) {
        output.appendLine(`> reload ${path.basename(manifest)} into Plugin ${slot} (grandMA2, Telnet)`);
        warnCollisions(ma2PluginsFolder(), name);
        return sendLines(reloadCommands('ma2', name, slot));
      }
      if (!ma2 && (via === 'osc' || (via === 'auto' && !bridge.status(bridgeDirFor('ma3')).running))) {
        output.appendLine(`> reload ${path.basename(manifest)} into Plugin ${slot} (grandMA3, OSC)`);
        const sent = await sendOsc(reloadCommands('ma3', name, slot));
        if (sent) {
          vscode.window.showInformationMessage(`${name} was sent over OSC, which gives no reply. If nothing happened on the console, connect with the LuaBridge instead.`, 'Connect...').then((pick) => {
            if (pick === 'Connect...') vscode.commands.executeCommand('ma3.connect');
          });
        }
        return sent;
      }
      output.appendLine(`> reload ${path.basename(manifest)} into Plugin ${slot}${ma2 ? ' (grandMA2)' : ''}`);
      try {
        const code = ma2 ? reloadLuaMa2(name, slot) : reloadLua(name, slot);
        const r = await bridge.run(bridgeDirFor(ma2 ? 'ma2' : 'ma3'), code, Math.max(cfg().get('bridge.timeout'), 10));
        output.appendLine(formatRun(r));
      } catch (err) {
        output.appendLine(`Not sent: ${err.message}`);
        offerConnect(`Reload failed: ${err.message}`);
      }
  }

  // A Lua file without a manifest cannot be imported by the console: offer to write one.
  function offerManifest(file) {
    vscode.window.showWarningMessage(`${path.basename(file)} is not a plugin yet: the console needs an .xml file next to it that names it.`, 'Create It').then((pick) => {
      if (pick === 'Create It') vscode.commands.executeCommand('ma3.createManifest', file);
    });
  }
  // The pool slot a plugin goes to: the setting, else the number last given for this plugin, else ask once.
  const slotOf = (manifest) => cfg().get('deployAndRun.slot') || (context.workspaceState.get('pluginSlots') || {})[manifest] || 0;
  async function askSlot(manifest) {
    const known = slotOf(manifest);
    if (known) return known;
    const name = path.basename(manifest, path.extname(manifest));
    const typed = await vscode.window.showInputBox({
      title: `Send ${name} to the console`,
      prompt: 'Plugin pool number. Pick an empty one: whatever is there is replaced. Asked once per plugin.',
      value: '1',
      validateInput: (v) => (/^[1-9]\d*$/.test(v) ? null : 'Type a whole number above 0'),
    });
    if (!typed) return 0;
    await context.workspaceState.update('pluginSlots', { ...(context.workspaceState.get('pluginSlots') || {}), [manifest]: Number(typed) });
    return Number(typed);
  }
  async function sendToConsole(manifest) {
    const slot = await askSlot(manifest);
    if (slot) await reloadOnConsole(manifest, slot);
  }

  function deployFile(file, quiet) {
    try {
      const manifest = findManifest(file);
      if (!manifest) {
        offerManifest(file);
        return null;
      }
      const ma2 = manifestIsMa2(manifest);
      const copied = deploy(manifest, ma2 ? ma2PluginsFolder() : pluginsFolder());
      const msg = `Copied ${copied.length} file${copied.length === 1 ? '' : 's'} to ${path.dirname(copied[0])}.`;
      if (quiet) vscode.window.setStatusBarMessage(msg, 3000);
      else {
        vscode.window.showInformationMessage(`${msg} The console does not load it by itself: import it into the plugin pool.`, 'Import and Start It', 'Copy Import Command').then((pick) => {
          if (pick === 'Import and Start It') sendToConsole(manifest);
          if (pick === 'Copy Import Command') vscode.commands.executeCommand('ma3.copyImportCommand');
        });
      }
      return manifest;
    } catch (err) {
      vscode.window.showErrorMessage(`Deploy failed: ${err.message}`);
      return null;
    }
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.deployAndRun', async () => {
      const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      if (!file) return needPlugin();
      await vscode.workspace.saveAll(false);
      const manifest = deployFile(file, true);
      if (!manifest) return;
      return sendToConsole(manifest);
    }),
    vscode.commands.registerCommand('ma3.deploy', (uri) => {
      const file = (uri && uri.fsPath) || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName);
      if (!file) return needPlugin();
      deployFile(file, false);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (userSetting('deployOnSave') && /\.(lua|xml)$/i.test(doc.fileName)) {
        try {
          const manifest = findManifest(doc.fileName) && deployFile(doc.fileName, true);
          // Hot reload: with ma3.deployOnSaveReload on, a running LuaBridge and a pool slot, the saved plugin is re-imported and started.
          const slot = manifest ? slotOf(manifest) : 0;
          if (manifest && slot && userSetting('deployOnSaveReload')) {
            const target = manifestIsMa2(manifest) ? 'ma2' : 'ma3';
            if (bridge.status(bridgeDirFor(target)).running) reloadOnConsole(manifest, slot);
          }
        } catch (err) {
          // A .lua or .xml that belongs to no plugin is not an error; anything else is shown, not swallowed.
          if (!/No XML manifest/i.test(String(err && err.message))) output.appendLine(`deploy on save: ${err && err.stack ? err.stack : err}`);
        }
      }
    })
  );

  // ---- copy a plugin onto a USB stick for a hardware console
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.exportToUsb', async (opts = {}) => {
      const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      const manifest = file && findManifest(file);
      if (!manifest) return needPlugin();
      await vscode.workspace.saveAll(false);
      let root = opts.root || cfg().get('usb.path');
      if (!root) {
        const drives = await listRemovableDrives();
        const picked = await vscode.window.showQuickPick(
          drives.map((d) => ({ label: d.label, description: d.root, root: d.root })).concat([{ label: 'Choose a folder...', description: 'any folder or drive root', root: '' }]),
          { placeHolder: drives.length ? 'USB stick to copy the plugin to' : 'No removable drive found; choose a folder' }
        );
        if (!picked) return null;
        root = picked.root;
        if (!root) {
          const dir = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: 'Stick or folder to copy the plugin to' });
          if (!dir) return null;
          root = dir[0].fsPath;
        }
      }
      try {
        const plan = planExport(manifest, root);
        if (plan.existing.length && !opts.yes) {
          const pick = await vscode.window.showWarningMessage(`${plan.existing.join(', ')} already exist in ${plan.dest}. Replace them?`, { modal: true }, 'Replace');
          if (pick !== 'Replace') return null;
        }
        const res = exportToStick(manifest, root);
        if (res.collisions.length) vscode.window.showWarningMessage(`grandMA2 imports every file starting with "${res.libName}", so ${res.collisions.join(', ')} on the stick creates a duplicate plugin. Remove it from the stick.`);
        const cmd = res.ma2 ? `Import "${res.libName}" At Plugin 1 /o /nc` : `Import Plugin Library "${res.libName}" At Plugin 1 /nc`;
        vscode.window.showInformationMessage(`Copied ${res.copied.length} file(s) to ${res.dest}. On the console, plug the stick in and import the plugin.`, 'Copy Import Command').then((pick) => {
          if (pick === 'Copy Import Command') vscode.env.clipboard.writeText(cmd);
        });
        return res;
      } catch (err) {
        vscode.window.showErrorMessage(`Export to USB failed: ${err.message}`);
      }
    })
  );

  // ---- release: check a plugin, set one version everywhere, zip it for sharing
  // opts (or a plain part name): {part, protect, yes} answer the questions up front.
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.packagePlugin', async (opts = {}) => {
      if (typeof opts === 'string') opts = { part: opts };
      const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      const manifest = file && findManifest(file);
      if (!manifest) return needPlugin();
      try {
        await vscode.workspace.saveAll(false);
        const dir = path.dirname(manifest);
        const ma2 = manifestIsMa2(manifest);
        const target = ma2 ? 'ma2' : 'ma3';
        const name = path.basename(manifest, path.extname(manifest));
        const xml = fs.readFileSync(manifest, 'utf8');
        const errors = checkManifest(xml, dir).filter((p) => p.severity === 'error');
        if (errors.length) throw new Error(errors.map((p) => p.message).join(' '));
        const files = filesForManifest(manifest).filter((f) => f !== manifest).map((f) => ({ name: path.basename(f), path: f, text: fs.readFileSync(f, 'utf8') }));
        const extras = fs.readdirSync(dir).filter((f) => isExtra(f) && fs.lstatSync(path.join(dir, f)).isFile()).map((f) => ({ name: f, data: fs.readFileSync(path.join(dir, f)) }));

        // 1. What would a buyer or a friend run into?
        const notes = [];
        for (const f of files) {
          const found = findBlockingLoops(f.text).map((b) => ({ line: b.line, message: 'this loop never gives the console a turn, so it freezes it' }));
          found.push(...lintRules(f.text, index.api, { target }).filter((x) => x.severity === 'warning'), ...leftovers(f.text));
          for (const x of found) notes.push(`${f.name}:${x.line + 1}: ${x.message}`);
        }
        if (!extras.some((e) => /^readme/i.test(e.name))) notes.push('There is no README. A few lines on what it does and how to start it help whoever gets it.');
        if (notes.length && !opts.yes) {
          output.show(true);
          output.appendLine(`> release check: ${name}`);
          notes.forEach((n) => output.appendLine(`  ${n}`));
          const go = await vscode.window.showWarningMessage(`${notes.length} thing${notes.length === 1 ? '' : 's'} to look at before releasing ${name}.`, { modal: true, detail: notes.slice(0, 8).join('\n') + (notes.length > 8 ? '\n... the rest is in the grandMA Devkit panel.' : '') }, 'Release Anyway');
          if (go !== 'Release Anyway') return null;
        }

        // 2. The version. A plan per choice, so that the list shows the numbers themselves.
        const plan = (part) => planRelease({ name, xml, manifestName: path.basename(manifest), ma2, files, extras, part });
        const now = plan('none').version;
        const part =
          opts.part ||
          ((
            await vscode.window.showQuickPick(
              [
                { label: plan('patch').version, description: 'a fix', part: 'patch' },
                { label: plan('minor').version, description: 'something new', part: 'minor' },
                { label: plan('major').version, description: 'a big change', part: 'major' },
                { label: now, description: 'keep the number', part: 'none' },
              ],
              { title: `Release ${name}`, placeHolder: `Version for this release (now ${now})` }
            )
          ) || {}).part;
        if (!part) return null;
        const rel = plan(part);

        // 3. Readable or compiled Lua (grandMA3 only).
        const compiled = {};
        let protect = opts.protect;
        if (!ma2 && protect === undefined && !opts.part) {
          const kind = await vscode.window.showQuickPick(
            [
              { label: 'Readable', detail: 'People can open and learn from the Lua', protect: false },
              { label: 'Protected', detail: 'The Lua is compiled on the connected grandMA3 onPC. Lines above "-- END OF SETTINGS" stay readable. Test the zip before you share it.', protect: true },
            ],
            { title: `Release ${name} ${rel.version}`, placeHolder: 'How should the Lua be shared?' }
          );
          if (!kind) return null;
          protect = kind.protect;
        }
        if (protect && !ma2) {
          const bdir = bridgeDirFor('ma3');
          if (!bridge.status(bdir).running) return offerConnect('A protected release is compiled by the console, and grandMA3 is not connected.');
          for (const f of rel.sources) {
            const { header, code } = splitSettings(f.text);
            const r = await bridge.run(bdir, compileLua(f.name, code), 10);
            if (!r.ok) throw new Error(`${f.name}: ${locate(r.error).message}`);
            compiled[f.name] = wrapCompiled({ name, version: rel.version, file: f.name, header, hex: unquote((r.returns || [])[0] || '') });
          }
        }

        // 4. Write: the zip first, then the new version into the plugin's own files.
        const dist = path.join(dir, 'dist');
        fs.mkdirSync(dist, { recursive: true });
        const out = path.join(dist, rel.zipName);
        // Reject symlinked output locations that would redirect the write outside the plugin folder.
        if (!isPathInside(dist, out) || !isPathInside(fs.realpathSync(dir), fs.realpathSync(dist))) throw new Error('Invalid file path');
        const outStat = fs.lstatSync(out, { throwIfNoEntry: false });
        if (outStat && outStat.isSymbolicLink()) throw new Error('Invalid file path');
        if (outStat && !opts.yes) {
          const again = await vscode.window.showWarningMessage(`${rel.zipName} already exists. Replace it?`, { modal: true, detail: 'If you already shared that version, pick a new number instead.' }, 'Replace');
          if (again !== 'Replace') return null;
        }
        const entries = rel.entries(compiled);
        fs.writeFileSync(out, zip(entries));
        if (rel.xmlChanged) fs.writeFileSync(manifest, rel.xml);
        rel.sources.forEach((f, i) => f.changed && fs.writeFileSync(files[i].path, f.text));
        vscode.window.showInformationMessage(`${name} ${rel.version} is ready: ${rel.zipName} (${entries.length} files${protect && !ma2 ? ', protected' : ''}).`, 'Show in Folder').then((pick) => {
          if (pick === 'Show in Folder') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(out));
        });
        return out;
      } catch (err) {
        vscode.window.showErrorMessage(`Not released: ${err.message}`);
      }
    })
  );

  // ---- new plugin (grandMA3 or grandMA2)
  const newPlugin = (ma2) => async (nameArg, starterId) => {
    const given = typeof nameArg === 'string';
    const which = ma2 ? 'grandMA2' : 'grandMA3';
    let id = starterId || 'blank';
    if (!given && !starterId) {
      const pick = await vscode.window.showQuickPick(STARTERS[ma2 ? 'ma2' : 'ma3'].map((t) => ({ label: t.label, detail: t.detail, id: t.id })), { title: `New ${which} plugin (1 of 2)`, placeHolder: 'What should it start with? You can change everything later.' });
      if (!pick) return;
      id = pick.id;
    }
    const name = given
      ? nameArg
      : await vscode.window.showInputBox({
          title: `New ${which} plugin (2 of 2)`,
          prompt: 'Name of the plugin. It becomes the folder and file name.',
          placeHolder: 'MyFirstPlugin',
          validateInput: (v) => (validName(v) ? null : 'Start with a letter; use only letters, digits, _ or - (no spaces).'),
        });
    if (!name) return;
    if (!validName(name)) return vscode.window.showErrorMessage(`"${name}" is not a valid plugin name.`);
    let root = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0] && vscode.workspace.workspaceFolders[0].uri;
    if (!root) {
      const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, title: `Where should the ${name} folder go?`, openLabel: 'Create Here' });
      if (!picked || !picked[0]) return;
      root = picked[0];
    }
    const dir = vscode.Uri.joinPath(root, name);
    const luaUri = vscode.Uri.joinPath(dir, `${name}.lua`);
    const xmlUri = vscode.Uri.joinPath(dir, `${name}.xml`);
    try {
      await vscode.workspace.fs.stat(dir);
      return vscode.window.showErrorMessage(`There is already a folder called ${name} here. Pick another name.`);
    } catch (_) {
      /* does not exist: good */
    }
    const enc = new TextEncoder();
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(luaUri, enc.encode(ma2 ? ma2LuaTemplate(name, id) : luaTemplate(name, id)));
    await vscode.workspace.fs.writeFile(xmlUri, enc.encode(ma2 ? ma2XmlTemplate(name, cfg().get('ma2.version')) : xmlTemplate(name, cfg().get('dataVersion'))));
    await vscode.window.showTextDocument(luaUri);
    if (!given) {
      vscode.window.showInformationMessage(`${name} is ready to edit. Run it on ${which} onPC to see it work.`, 'Run').then((pick) => {
        if (pick === 'Run') vscode.commands.executeCommand('ma3.runOnConsole');
      });
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.newPlugin', newPlugin(false)),
    vscode.commands.registerCommand('ma3.newPluginMa2', newPlugin(true)),
    // The .xml a Lua file needs before the console can import it, for plugins that began as a single file.
    vscode.commands.registerCommand('ma3.createManifest', async (fileArg) => {
      const file = typeof fileArg === 'string' ? fileArg : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      if (!file || !/\.lua$/i.test(file) || !path.isAbsolute(file)) return vscode.window.showWarningMessage('Open and save the Lua file first.');
      const name = path.basename(file, path.extname(file));
      const out = path.join(path.dirname(file), `${name}.xml`);
      const open = vscode.workspace.textDocuments.find((d) => d.fileName === file);
      const text = open ? open.getText() : fs.readFileSync(file, 'utf8');
      const xml = targetOfFile(text, file) === 'ma2' ? ma2XmlTemplate(xmlText(name), cfg().get('ma2.version')) : xmlTemplate(xmlText(name), cfg().get('dataVersion'));
      try {
        fs.writeFileSync(out, xml, { flag: 'wx' }); // never over an existing file
      } catch (err) {
        return vscode.window.showErrorMessage(err.code === 'EEXIST' ? `${name}.xml already exists but does not name ${path.basename(file)}. Open it and check its file name.` : `Could not write ${name}.xml: ${err.message}`);
      }
      manifestCache.clear();
      const returns = /^return\b/m.test(text);
      vscode.window.showInformationMessage(`${name}.xml created: ${path.basename(file)} is now a plugin.${returns ? '' : ' It still has to end with "return Main", where Main is the function to start.'}`);
      return out;
    })
  );

  // ---- import command helper
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.copyImportCommand', async (slotArg) => {
      const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      const manifest = file && findManifest(file);
      if (!manifest) return needPlugin();
      const lib = path.basename(manifest, path.extname(manifest));
      const slot =
        slotArg !== undefined
          ? String(slotArg)
          : await vscode.window.showInputBox({ prompt: 'Plugin pool slot', value: '1', validateInput: (v) => (/^\d+$/.test(v) ? null : 'Number') });
      if (!slot) return;
      if (!/^\d+$/.test(slot)) return vscode.window.showErrorMessage('Plugin pool slot must be a number.');
      // The Library form creates a real plugin; plain `Import "x" At Plugin` makes an empty UserPlugin.
      const [command] = reloadCommands(manifestIsMa2(manifest) ? 'ma2' : 'ma3', lib, slot);
      await vscode.env.clipboard.writeText(command);
      notify('Import command copied. Paste it into the console command line.');
    })
  );

  // ---- run on console through the LuaBridge plugin
  const output = vscode.window.createOutputChannel('grandMA Devkit');
  // A plain confirmation does not need a pop-up the user must dismiss: a few seconds in the status bar, and a line in the panel.
  // An error about the console connection gets a way forward: the Connect menu (install the LuaBridge, OSC, Telnet).
  const offerConnect = (msg) =>
    vscode.window.showErrorMessage(msg, 'Connect...').then((pick) => {
      if (pick === 'Connect...') vscode.commands.executeCommand('ma3.connect');
    });
  const notify = (msg) => {
    output.appendLine(msg);
    vscode.window.setStatusBarMessage(`$(check) ${msg}`, 6000);
  };
  const runDiagnostics = vscode.languages.createDiagnosticCollection('ma3-run');
  context.subscriptions.push(output, runDiagnostics);
  // The error on its line, with what it means.
  function markError(uri, line, error) {
    const message = locate(error).message;
    const why = explain(message);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    const range = open ? open.lineAt(Math.min(line, open.lineCount - 1)).range : new vscode.Range(line, 0, line, 200);
    runDiagnostics.set(uri, [new vscode.Diagnostic(range, why ? `${message}\n${why}` : message, vscode.DiagnosticSeverity.Error)]);
  }
  // The manifest of the plugin a file belongs to, or null (also when several manifests claim it).
  function pluginManifest(file) {
    try {
      const manifest = /\.(lua|xml)$/i.test(file) && !/\.test\.lua$/i.test(file) ? findManifest(file) : null;
      return manifest && parseManifest(fs.readFileSync(manifest, 'utf8')).length ? manifest : null;
    } catch (_) {
      return null;
    }
  }
  // Loads the plugin's Lua files as they are in the editor and starts its main function, without importing anything.
  async function runPlugin(manifest, arg) {
    const target = manifestIsMa2(manifest) ? 'ma2' : 'ma3';
    const dir = bridgeDirFor(target);
    const name = path.basename(manifest, path.extname(manifest));
    try {
      const plugin = parseManifest(fs.readFileSync(manifest, 'utf8'))[0];
      filesForManifest(manifest); // refuses component paths outside the plugin folder
      const components = plugin.components.filter((c) => c.fileName).map((c) => {
        const file = path.join(path.dirname(manifest), c.fileName);
        const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && path.resolve(d.fileName) === path.resolve(file));
        return { name: c.name, file: path.basename(file), path: file, text: open ? open.getText() : fs.readFileSync(file, 'utf8') };
      });
      components.forEach((c) => runDiagnostics.delete(vscode.Uri.file(c.path)));
      const code = buildPluginRunLua({ name: plugin.name || name, target, components, arg });
      output.show(true);
      output.appendLine(`> run plugin ${name}${arg ? ` "${arg}"` : ''}`);
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Running ${name}. If it shows a pop-up, answer it on the console.` }, () => bridge.run(dir, code, 0, TOTAL_S + 30));
      output.appendLine(formatRun(r));
      if (!r.ok) {
        const at = locate(r.error);
        const c = components.find((x) => x.file === path.basename(at.file || ''));
        if (c && at.line) markError(vscode.Uri.file(c.path), at.line - 1, r.error);
      }
      return r;
    } catch (err) {
      output.appendLine(`Not run: ${err.message}`);
      if (bridge.status(dir).running) vscode.window.showErrorMessage(`Run failed: ${err.message}`);
      else offerConnect(`Run failed: ${err.message}`);
    }
  }
  const bridgeDir = () => bridgeDirFor('ma3');
  // Status and reset follow the active Lua file's console, and fall back to grandMA3.
  const activeTarget = () => {
    const ed = vscode.window.activeTextEditor;
    return ed && ed.document.languageId === 'lua' ? targetOf(ed.document) : 'ma3';
  };
  const lastTarget = () => (cfg().get('target') === 'ma2' ? 'ma2' : activeTarget());

  context.subscriptions.push(
    // The whole file of a plugin: start the plugin. A selection, or a Lua file that is not part of a plugin: run that text.
    vscode.commands.registerCommand('ma3.runOnConsole', async () => {
      const editor = vscode.window.activeTextEditor;
      const plugin = editor && editor.selection.isEmpty ? pluginManifest(editor.document.fileName) : null;
      if (plugin) return runPlugin(plugin, '');
      if (!editor || editor.document.languageId !== 'lua') return vscode.window.showWarningMessage('Open a Lua file first.');
      const sel = editor.selection;
      const code = sel.isEmpty ? editor.document.getText() : editor.document.getText(sel);
      const offset = sel.isEmpty ? 0 : sel.start.line;
      runDiagnostics.delete(editor.document.uri);
      output.show(true);
      output.appendLine(`> run ${path.basename(editor.document.fileName)}${sel.isEmpty ? '' : ` (lines ${sel.start.line + 1}-${sel.end.line + 1})`}`);
      try {
        const r = await bridge.run(bridgeDirFor(targetOf(editor.document)), code, cfg().get('bridge.timeout'));
        output.appendLine(formatRun(r, { offset }));
        const line = r.ok ? null : bridge.errorLine(r.error, offset);
        if (line !== null) markError(editor.document.uri, line, r.error);
      } catch (err) {
        output.appendLine(`Not run: ${err.message}`);
        offerConnect(`Run failed: ${err.message}`);
      }
    }),
    vscode.commands.registerCommand('ma3.runPluginWithArgument', async (argArg) => {
      const file = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      const manifest = file && pluginManifest(file);
      if (!manifest) return needPlugin();
      const name = path.basename(manifest, path.extname(manifest));
      const last = context.workspaceState.get('pluginArguments') || {};
      const arg = typeof argArg === 'string' ? argArg : await vscode.window.showInputBox({ title: `Run ${name} with an argument`, prompt: `The text you would type after the plugin on the console: Plugin 1 "this text"`, value: last[manifest] || '' });
      if (arg === undefined) return;
      await context.workspaceState.update('pluginArguments', { ...last, [manifest]: arg });
      return runPlugin(manifest, arg);
    }),
    vscode.commands.registerCommand('ma3.bridgeStatus', () => {
      const target = activeTarget();
      const st = bridge.status(bridgeDirFor(target));
      const which = target === 'ma2' ? 'LuaBridge (grandMA2)' : 'LuaBridge';
      if (st.running) return vscode.window.showInformationMessage(`Connected. ${which} running (last sign of life ${st.ageS}s ago).`);
      const seen = st.ageS === undefined ? 'It has not run on this computer yet.' : 'It ran before and has stopped; loading a show stops it.';
      return offerConnect(`Not connected: ${which} not running. ${seen}`);
    }),
    vscode.commands.registerCommand('ma3.bridgeReset', async () => {
      try {
        await bridge.reset(bridgeDirFor(activeTarget()));
        vscode.window.setStatusBarMessage('LuaBridge globals cleared', 3000);
      } catch (err) {
        vscode.window.showErrorMessage(`Reset failed: ${err.message}`);
      }
    })
  );

  // ---- console object browser (tree of Root() through the bridge)
  const treeChanged = new vscode.EventEmitter();
  const luaPath = (p) => `Root()${p.map((i) => `[${i}]`).join('')}`;
  // Verified command-line forms and creation commands for the object at this Lua path, as a Markdown block.
  const extraMd = (lua) => {
    const md = nodeIndex.nodeMarkdown(lua);
    return md ? `\n\n${md}` : '';
  };
  let treeTarget = 'ma3';
  const ma2Lua = (addr) => `gma.show.getobj.handle("${addr}")`;
  // No console bridge: browse the bundled tree instead (one sample per class path).
  const offlineNodes = (target, path) => {
    const rows = offlineChildren(target, path);
    treeView.description = `${target === 'ma2' ? 'grandMA2' : 'grandMA3'} (offline: bundled data)`;
    return rows.map((c) => {
      const item = new vscode.TreeItem(c.name, c.count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.description = c.cls === c.name ? c.addr : `${c.cls} ${c.addr}`.trim();
      const sch = target === 'ma2' ? props.ma2Props(c.cls) : props.ma3Props(c.cls);
      const where = target === 'ma2' ? c.addr : '`' + c.lua + '`' + extraMd(c.lua);
      item.tooltip = new vscode.MarkdownString(`${c.name}\n\n${where}\n\n${props.propsMarkdown(c.cls, sch, 25)}\n\n_Bundled data: start the LuaBridge for the live tree._`);
      item.contextValue = 'ma3object';
      const node = { item, path: path.concat(c.index), addr: c.addr, cls: c.cls, offline: true };
      if (target === 'ma2') {
        node.target = 'ma2';
        node.parts = String(c.addr).split('.');
      }
      return node;
    });
  };
  const objectTree = {
    onDidChangeTreeData: treeChanged.event,
    getTreeItem: (el) => el.item,
    async getChildren(el) {
      const path = el ? el.path : [];
      if (treeTarget === 'ma2') {
        try {
          const r = await bridge.run(bridgeDirFor('ma2'), ma2TreeLua(path), cfg().get('bridge.timeout'));
          if (!r.ok) throw new Error(String(r.error).split(String.fromCharCode(10))[0]);
          treeView.description = 'grandMA2';
          const { total, items } = parseMa2Tree(r.returns);
          const nodes = items.map((c) => {
            // Under the roots the index is the root number; below them a 0-based slot, and the pool number names the object.
            const parts = (el ? el.parts : []).concat(el ? c.number : c.index);
            const addr = ma2Address(parts);
            const item = new vscode.TreeItem(c.name.trim() || c.cls, c.amount > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
            item.description = c.cls;
            const p2 = props.ma2Props(c.cls);
            item.tooltip = new vscode.MarkdownString(`${c.name}\n\n${addr || '(no address: unnumbered object)'}\n\n${c.amount} slot${c.amount === 1 ? '' : 's'}${p2.length ? `\n\n${props.propsMarkdown(c.cls, p2)}` : ''}`);
            item.contextValue = 'ma3object';
            return { item, path: path.concat(c.index), parts, addr, target: 'ma2', cls: c.cls };
          });
          const last = items.length ? items[items.length - 1].index : -1;
          if (el && last + 1 < total) {
            nodes.push({ item: new vscode.TreeItem(`${total - last - 1} more slots not shown`), path, parts: el.parts });
          }
          return nodes;
        } catch (err) {
          return offlineNodes('ma2', path);
        }
      }
      try {
        const r = await bridge.run(bridgeDir(), listLua(path), cfg().get('bridge.timeout'));
        if (!r.ok) throw new Error(String(r.error).split('\n')[0]);
        treeView.description = 'grandMA3';
        const { total, items } = parseList(r.returns);
        const nodes = items.map((c) => {
          const item = new vscode.TreeItem(c.name, c.count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
          item.description = c.addr;
          const p3 = props.ma3Props(c.cls);
          item.tooltip = new vscode.MarkdownString(`${c.name}\n\n\`${luaPath(path.concat(c.index))}\`\n\n${c.count} child${c.count === 1 ? '' : 'ren'}${extraMd(luaPath(path.concat(c.index)))}\n\n${props.propsMarkdown(c.cls, p3, 25)}`);
          item.contextValue = 'ma3object';
          return { item, path: path.concat(c.index), addr: c.addr, cls: c.cls };
        });
        const last = items.length ? items[items.length - 1].index : 0;
        if (last < total) {
          const item = new vscode.TreeItem(`${total - last} more not shown`);
          item.description = 'index into it from Lua';
          nodes.push({ item, path });
        }
        return nodes;
      } catch (err) {
        return offlineNodes('ma3', path);
      }
    },
  };
  const treeView = vscode.window.createTreeView('ma3.objects', { treeDataProvider: objectTree });
  treeView.description = 'grandMA3';
  context.subscriptions.push(
    treeView,
    vscode.commands.registerCommand('ma3.objects.refresh', () => treeChanged.fire()),
    vscode.commands.registerCommand('ma3.objects.switch', (target) => {
      treeTarget = target === 'ma2' || target === 'ma3' ? target : treeTarget === 'ma3' ? 'ma2' : 'ma3';
      treeView.description = treeTarget === 'ma2' ? 'grandMA2' : 'grandMA3';
      treeChanged.fire();
      return treeTarget;
    }),
    vscode.commands.registerCommand('ma3.objects.copyPath', async (el) => {
      if (!el || !el.path) return;
      const text = el.target === 'ma2' ? (el.addr ? ma2Lua(el.addr) : null) : luaPath(el.path);
      if (!text) return vscode.window.showWarningMessage('This object has no pool number, so it has no address.');
      await vscode.env.clipboard.writeText(text);
      vscode.window.setStatusBarMessage(`Copied ${text}`, 3000);
      return text;
    }),
    vscode.commands.registerCommand('ma3.objects.showProperties', async (el) => {
      if (!el || !el.path) return;
      const out = output; // one panel for everything the extension prints
      out.show(true);
      out.appendLine(`
--- properties of ${el.addr || el.path.join('.')} ---`);
      const row = (p) => `${p.name.padEnd(28)} ${String(p.type).padEnd(16)} ${p.readOnly ? 'ro' : 'rw'}  ${p.value !== undefined ? p.value : ''}${p.enumName ? `  [${p.enumName}]` : ''}`;
      if (el.target === 'ma2') {
        out.appendLine(`${el.addr || el.path.join('.')}  (grandMA2, from the bundled schema; no live values)`);
        props.ma2Props(el.cls || '').forEach((p) => out.appendLine(`${p.name.padEnd(28)} ${p.type}${props.ma2ValuesText(p) ? `  [${props.ma2ValuesText(p)}]` : ''}`));
      } else {
        let live = null;
        try {
          const r = await bridge.run(bridgeDir(), props.propValuesLua(el.path), cfg().get('bridge.timeout'));
          if (r.ok) live = props.parsePropValues(r.returns);
        } catch (_) {
          live = null;
        }
        const cls = live ? live.cls : el.cls || '';
        out.appendLine(`${luaPath(el.path)}  ${cls}  (${live ? 'live values from the console' : 'bundled schema; the LuaBridge is not running, so no values'})`);
        (live ? live.props : props.ma3Props(cls)).forEach((p) => out.appendLine(row(p)));
      }
      out.show(true);
    }),
    vscode.commands.registerCommand('ma3.objects.copyAddress', async (el) => {
      if (!el || !el.addr) return;
      await vscode.env.clipboard.writeText(el.addr);
      vscode.window.setStatusBarMessage(`Copied ${el.addr}`, 3000);
    }),
    vscode.commands.registerCommand('ma3.objects.insertPath', async (el) => {
      const editor = vscode.window.activeTextEditor;
      if (!el || !el.path || !editor) return;
      const text = el.target === 'ma2' ? (el.addr ? ma2Lua(el.addr) : null) : luaPath(el.path);
      if (!text) return vscode.window.showWarningMessage('This object has no pool number, so it has no address.');
      await editor.edit((b) => b.insert(editor.selection.active, text));
    }),
    // Search the bundled grandMA3 tree by class, name, Lua path, address or command form (works without a console).
    vscode.commands.registerCommand('ma3.objects.search', async () => {
      const qp = vscode.window.createQuickPick();
      qp.placeholder = 'Search the grandMA3 object tree: class, name, Lua path, address or command form';
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;
      const toItem = (n) => ({
        label: n.label,
        description: `${n.cls !== n.label ? `${n.cls}  ` : ''}${n.lua}${n.addr ? `  |  ${n.addr}` : ''}`,
        detail: [n.forms.length ? `Command line: ${n.forms.join(', ')}` : '', n.creates.length ? `Create: ${n.creates.join(' ; ')}` : ''].filter(Boolean).join('   '),
        node: n,
        alwaysShow: true,
      });
      qp.onDidChangeValue((v) => {
        qp.items = nodeIndex.searchNodes(v).slice(0, 150).map(toItem);
      });
      const picked = await new Promise((resolve) => {
        qp.onDidAccept(() => resolve(qp.selectedItems[0] || null));
        qp.onDidHide(() => resolve(null));
        qp.show();
      });
      qp.dispose();
      if (!picked) return;
      const n = picked.node;
      const actions = [
        { label: 'Copy Lua path', run: () => vscode.env.clipboard.writeText(n.lua) },
        { label: 'Insert Lua path at cursor', run: () => insertAtCursor(n.lua) },
        ...(n.addr ? [{ label: `Copy address (${n.addr})`, run: () => vscode.env.clipboard.writeText(n.addr) }] : []),
        ...n.forms.map((f) => ({ label: `Copy command form: ${f}`, run: () => vscode.env.clipboard.writeText(f) })),
        ...n.creates.map((c) => ({ label: `Insert creation command: ${c}`, run: () => insertAtCursor(`Cmd("${c}")`) })),
        { label: 'Show properties', run: () => vscode.commands.executeCommand('ma3.objects.showProperties', { path: (n.lua.match(/\[(\d+)\]/g) || []).map((x) => Number(x.slice(1, -1))), cls: n.cls }) },
      ];
      const act = await vscode.window.showQuickPick(actions, { placeHolder: `${n.label}: what next?` });
      if (act) await act.run();
    }),
    // Insert a creation command (the exact Store or Set command that makes one of these objects) as a Cmd() call.
    vscode.commands.registerCommand('ma3.objects.insertCreate', async () => {
      const rows = nodeIndex.flatNodes().filter((n) => n.creates.length);
      const pick = await vscode.window.showQuickPick(
        rows.flatMap((n) => n.creates.map((c) => ({ label: n.label, description: c, detail: n.lua, cmd: c }))),
        { placeHolder: 'Insert the command that creates one of these', matchOnDescription: true }
      );
      if (pick) await insertAtCursor(`Cmd("${pick.cmd}")`);
    })
  );
  const insertAtCursor = async (text) => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return vscode.window.showWarningMessage('Open a file to insert into.');
    await editor.edit((b) => b.insert(editor.selection.active, text));
  };


  // ---- console REPL and inspector: type Lua, expand the result as a tree, watch expressions (both consoles)
  let replPanel = null;
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.repl.open', () => {
      if (replPanel) return replPanel.reveal();
      const { replLua, parseRepl } = require('./lib/repl');
      const { replHtml, tidyExpr, rootIndexPath } = require('./lib/replPanel');
      const panel = vscode.window.createWebviewPanel('ma3.repl', 'grandMA Console', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      replPanel = panel;
      panel.onDidDispose(() => (replPanel = null), null, context.subscriptions);
      const nonce = require('crypto').randomBytes(16).toString('hex');
      panel.webview.html = replHtml(nonce, activeTarget());
      const evalOn = async (target, expr, mode) => {
        const dir = bridgeDirFor(target === 'ma2' ? 'ma2' : 'ma3');
        try {
          const r = await bridge.run(dir, replLua(expr, mode), cfg().get('bridge.timeout'));
          if (!r.ok) return { error: String(r.error).split('\n')[0] };
          return parseRepl(r.returns);
        } catch (err) {
          return { error: err.message };
        }
      };
      panel.webview.onDidReceiveMessage(async (m) => {
        if (!m || typeof m.cmd !== 'string') return;
        const expr = typeof m.expr === 'string' ? m.expr.slice(0, 4000) : '';
        if (m.cmd === 'run') panel.webview.postMessage({ type: 'run', id: m.id, expr, reply: await evalOn(m.target, expr, 'run') });
        else if (m.cmd === 'expand') panel.webview.postMessage({ type: 'children', id: m.id, reply: await evalOn(m.target, expr, 'children') });
        else if (m.cmd === 'watch') {
          const results = [];
          for (const w of (Array.isArray(m.exprs) ? m.exprs : []).slice(0, 20)) results.push(await evalOn(m.target, String(w).slice(0, 4000), 'run'));
          panel.webview.postMessage({ type: 'watch', results });
        } else if (m.cmd === 'copy') {
          await vscode.env.clipboard.writeText(tidyExpr(expr));
          vscode.window.setStatusBarMessage(`Copied ${tidyExpr(expr)}`, 3000);
        } else if (m.cmd === 'insert') {
          const editor = vscode.window.activeTextEditor;
          if (editor) await editor.edit((b) => b.insert(editor.selection.active, tidyExpr(expr)));
          else vscode.window.showWarningMessage('Open a file to insert into.');
        } else if (m.cmd === 'props') {
          const path = rootIndexPath(expr);
          if (path) vscode.commands.executeCommand('ma3.objects.showProperties', { path, cls: '' });
          else vscode.window.showInformationMessage('Show Properties needs a Root()[n]... expression; this object came from another expression.');
        }
      });
    })
  );

  // ---- dialog / menu flow designer (stage A): MessageBox dialogs linked by their buttons, with Lua out and import in
  let dialogPanel = null;
  let lastTextEditor = vscode.window.activeTextEditor;
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((e) => { if (e) lastTextEditor = e; }));
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.dialogDesigner.open', () => {
      if (dialogPanel) return dialogPanel.reveal();
      const dm = require('./lib/dialogModel');
      const { dialogHtml } = require('./lib/dialogPanel');
      const panel = vscode.window.createWebviewPanel('ma3.dialogDesigner', 'grandMA Dialog Designer', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      dialogPanel = panel;
      panel.onDidDispose(() => (dialogPanel = null), null, context.subscriptions);
      panel.webview.html = dialogHtml(require('crypto').randomBytes(16).toString('hex'));
      const post = (m) => panel.webview.postMessage(m);
      const targetEditor = () => {
        const e = vscode.window.activeTextEditor || lastTextEditor;
        return e && !e.document.isClosed ? e : null;
      };
      const asFlow = (f) => (f && Array.isArray(f.dialogs) && f.dialogs.length <= dm.MAX_DIALOGS ? f : null);
      panel.webview.onDidReceiveMessage(async (m) => {
        if (!m || typeof m.cmd !== 'string') return;
        if (m.cmd === 'ready') return post({ type: 'load', flow: dm.newFlow(), note: '' });
        const flow = asFlow(m.flow);
        if (!flow) return;
        const problems = dm.validate(flow);
        const lua = dm.hasErrors(problems) ? '-- Fix the errors listed under Problems to get code.' : dm.generate(flow);
        if (m.cmd === 'change') return post({ type: 'result', lua, problems });
        if (m.cmd === 'copy') {
          if (dm.hasErrors(problems)) return post({ type: 'note', note: 'Fix the errors first.' });
          await vscode.env.clipboard.writeText(lua);
          return post({ type: 'note', note: 'Copied.' });
        }
        if (m.cmd === 'insert') {
          if (dm.hasErrors(problems)) return post({ type: 'note', note: 'Fix the errors first.' });
          const editor = targetEditor();
          if (!editor) return vscode.window.showWarningMessage('Open a Lua file to insert into.');
          await editor.edit((b) => b.replace(editor.selection, lua));
          return post({ type: 'note', note: 'Inserted.' });
        }
        if (m.cmd === 'import') {
          const editor = targetEditor();
          if (!editor) return vscode.window.showWarningMessage('Open a Lua file to import from.');
          const text = editor.selection.isEmpty ? editor.document.getText() : editor.document.getText(editor.selection);
          const { flow: found, skipped } = dm.importMessageBoxes(text);
          if (!found.dialogs.length) return post({ type: 'note', note: skipped ? `${skipped} MessageBox call(s) use variables and cannot be imported.` : 'No MessageBox({...}) call found.' });
          return post({ type: 'load', flow: found, note: `Imported ${found.dialogs.length} dialog(s)${skipped ? `, ${skipped} skipped (they use variables)` : ''}. Buttons are not linked yet.` });
        }
        if (m.cmd === 'preview') {
          if (dm.hasErrors(problems)) return post({ type: 'note', note: 'Fix the errors first.' });
          post({ type: 'note', note: 'Showing on the console... answer the dialog there.' });
          try {
            const r = await bridge.run(bridgeDirFor('ma3'), lua, 120000);
            post({ type: 'note', note: r.ok ? 'The dialog was closed on the console.' : `Console: ${String(r.error).split('\n')[0]}` });
          } catch (err) {
            post({ type: 'note', note: `Console not reachable: ${err.message}` });
          }
        }
      });
    })
  );

  // ---- overlay designer (stage B): a window (title bar + grid) or free screen objects on a grandMA3 screen overlay
  let overlayPanel = null;
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.overlayDesigner.open', () => {
      if (overlayPanel) return overlayPanel.reveal();
      const om = require('./lib/overlayModel');
      const { overlayHtml } = require('./lib/overlayPanel');
      const panel = vscode.window.createWebviewPanel('ma3.overlayDesigner', 'grandMA Overlay Designer', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      overlayPanel = panel;
      panel.onDidDispose(() => (overlayPanel = null), null, context.subscriptions);
      panel.webview.html = overlayHtml(require('crypto').randomBytes(16).toString('hex'));
      const post = (m) => panel.webview.postMessage(m);
      const targetEditor = () => {
        const e = vscode.window.activeTextEditor || lastTextEditor;
        return e && !e.document.isClosed ? e : null;
      };
      // The page is our own, but a design is still checked for shape and size before the model reads it.
      const asOverlay = (d) => {
        if (!d || (d.mode !== 'window' && d.mode !== 'screen') || !Array.isArray(d.items)) return null;
        let count = 0, deep = 0;
        const scan = (items, depth) => {
          deep = Math.max(deep, depth);
          for (const it of items) {
            if (!it || typeof it !== 'object' || ++count > om.MAX_ITEMS + 1) return false;
            if (it.type === 'grid' && (!Array.isArray(it.items) || depth >= om.MAX_DEPTH + 1 || !scan(it.items, depth + 1))) return false;
          }
          return true;
        };
        return scan(d.items, 1) ? d : null;
      };
      panel.webview.onDidReceiveMessage(async (m) => {
        if (!m || typeof m.cmd !== 'string') return;
        if (m.cmd === 'ready') return post({ type: 'load', overlay: om.newOverlay(), note: '' });
        if (m.cmd === 'mode') return post({ type: 'load', overlay: om.newOverlay(m.mode === 'screen' ? 'screen' : 'window'), note: 'New design.' });
        if (m.cmd === 'import') {
          const editor = targetEditor();
          if (!editor) return vscode.window.showWarningMessage('Open a Lua file to import from.');
          const found = om.importDesign(editor.document.getText());
          return found ? post({ type: 'load', overlay: found, note: 'Imported the design saved in this file.' }) : post({ type: 'note', note: 'This file has no design saved by the designer.' });
        }
        const overlay = asOverlay(m.overlay);
        if (!overlay) return;
        const problems = om.validate(overlay);
        const bad = om.hasErrors(problems);
        const lua = bad ? '-- Fix the errors listed under Problems to get code.' : om.generate(overlay);
        if (m.cmd === 'change') return post({ type: 'result', lua, problems, rects: om.layoutRects(overlay) });
        if (bad) return post({ type: 'note', note: 'Fix the errors first.' });
        if (m.cmd === 'copy') {
          await vscode.env.clipboard.writeText(lua);
          return post({ type: 'note', note: 'Copied.' });
        }
        if (m.cmd === 'insert') {
          const editor = targetEditor();
          if (!editor) return vscode.window.showWarningMessage('Open a Lua file to insert into.');
          await editor.edit((b) => b.replace(editor.selection, lua));
          return post({ type: 'note', note: 'Inserted.' });
        }
        if (m.cmd === 'preview') {
          // Run the design on the console with a throw-away signal table: it looks right but its buttons do nothing.
          // A screen overlay has no close button, so it is taken down again after 8 seconds.
          const screen = overlay.mode === 'screen';
          const run = `local chunk = load(${om.luaStr(lua)}, "design", "t", _ENV)\nlocal open, close = chunk("Preview", nil, {}, nil)\nopen()\n${screen ? 'Timer(function() close() end, 8, 1)\n' : ''}`;
          post({ type: 'note', note: screen ? 'Showing on the console for 8 seconds...' : 'Showing on the console; close it with its X button.' });
          try {
            const r = await bridge.run(bridgeDirFor('ma3'), run, cfg().get('bridge.timeout'));
            if (!r.ok) post({ type: 'note', note: `Console: ${String(r.error).split('\n')[0]}` });
          } catch (err) {
            post({ type: 'note', note: `Console not reachable: ${err.message}` });
          }
        }
      });
    })
  );

  // ---- Telnet to the console command line (verified on grandMA2 onPC 3.9.61; grandMA3 onPC does not listen)
  const telnetOut = output; // console replies share the one grandMA Devkit panel
  // The Telnet destination receives the stored console password, so it may only come from the user's own
  // settings (or the built-in default). Values supplied by a workspace (.vscode/settings.json,
  // *.code-workspace, folder settings) are ignored, since an untrusted workspace could redirect the login.
  const userOnlySetting = (key) => {
    const info = cfg().inspect(key);
    return info && info.globalValue !== undefined ? info.globalValue : info && info.defaultValue;
  };
  const telnetOptions = async () => ({
    host: userOnlySetting('telnet.host'),
    port: userOnlySetting('telnet.port'),
    allowInsecureRemote: userOnlySetting('telnet.allowInsecureRemote') === true,
    user: cfg().get('telnet.user'),
    password: (await context.secrets.get('ma3.telnet.password')) || '',
    gapMs: cfg().get('telnet.gapMs'),
  });
  // Commands that discard work or end the session are confirmed before they go out.
  const RISKY = /^\s*(NewShow|LoadShow|Delete|Unpatch|Format|Reset|Shutdown|Reboot|ClearAll)\b/i;
  async function confirmRisky(commands) {
    const risky = commands.filter((c) => RISKY.test(c));
    if (!risky.length) return true;
    const pick = await vscode.window.showWarningMessage(`Send ${risky.length === 1 ? 'this command' : 'these commands'} to the console?\n${risky.join('\n')}`, { modal: true }, 'Send');
    return pick === 'Send';
  }
  // Runs commands one after another in a fresh session, stopping at the first console error.
  // A stray `Name.xml.backup...` next to the plugin makes `Import "Name"` create a duplicate plugin.
  function warnCollisions(dir, name) {
    const extra = importCollisions(dir, name);
    if (extra.length) {
      vscode.window.showWarningMessage(`grandMA2 imports every file starting with "${name}", so ${extra.join(', ')} in ${dir} creates a duplicate plugin. Move it out of the plugins folder.`);
    }
    return extra;
  }
  async function sendLines(commands) {
    telnetOut.show(true);
    try {
      const session = await openSession(await telnetOptions());
      try {
        const done = [];
        for (const cmd of commands) {
          telnetOut.appendLine(`> ${cmd}`);
          const r = await session.send(cmd);
          for (const l of r.lines) if (!/^Executing : /.test(l)) telnetOut.appendLine(`  ${l}`);
          done.push({ cmd, ...r });
          if (r.errors.length) break;
        }
        return done;
      } finally {
        session.close();
      }
    } catch (err) {
      telnetOut.appendLine(`telnet error: ${err.message}`);
      vscode.window.showErrorMessage(`Telnet failed: ${err.message}`);
      return null;
    }
  }
  // The Connect page (lib/connectPanel.js): copies the LuaBridge files, shows the two lines to paste, watches for the bridge.
  let connectPage = null;
  function openConnect(target) {
    if (connectPage) connectPage.dispose();
    const ma2 = target === 'ma2';
    const dest = ma2 ? ma2PluginsFolder() : pluginsFolder();
    const which = ma2 ? 'grandMA2' : 'grandMA3';
    let slot = cfg().get('bridge.slot') || 99;
    let problem = '';
    try {
      // The library folder comes with onPC; making it up here would hide that onPC is missing.
      if (!dest || !fs.existsSync(dest)) {
        const base = dest && !ma2 ? path.resolve(dest, '..', '..', '..') : '';
        if (!base || !fs.existsSync(base)) throw new Error(`${which} onPC was not found on this computer. Install it, or set its plugins folder in the settings (${ma2 ? 'ma3.ma2.pluginsPath' : 'ma3.pluginsPath'}).`);
        fs.mkdirSync(dest, { recursive: true });
      }
      for (const n of ma2 ? ['LuaBridge_MA2.lua', 'LuaBridge_MA2.xml'] : ['LuaBridge.lua', 'LuaBridge.xml']) fs.copyFileSync(path.join(context.extensionPath, 'bridge', n), path.join(dest, n));
      if (ma2) warnCollisions(dest, 'LuaBridge_MA2');
    } catch (err) {
      problem = /onPC was not found/.test(err.message) ? err.message : `The LuaBridge files could not be copied: ${err.message}`;
    }
    // The commands act on the file that was open before this page took the focus.
    const editor = vscode.window.activeTextEditor;
    const panel = vscode.window.createWebviewPanel('ma3.connectPage', `Connect to ${which}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    connectPage = panel;
    const state = () => ({ type: 'state', running: bridge.status(bridgeDirFor(target)).running, problem, commands: bridgeCommands(target, slot) });
    let last = '';
    const post = (force) => {
      const s = state();
      const key = JSON.stringify(s);
      if (force || key !== last) panel.webview.postMessage(s);
      last = key;
    };
    const timer = setInterval(() => post(false), 1000);
    panel.onDidDispose(() => {
      clearInterval(timer);
      if (connectPage === panel) connectPage = null;
    }, null, context.subscriptions);
    panel.webview.onDidReceiveMessage(async (m) => {
      if (!m || typeof m.cmd !== 'string') return;
      if (m.cmd === 'ready') return post(true);
      if (m.cmd === 'slot') {
        if (/^[1-9]\d{0,4}$/.test(String(m.slot))) slot = Number(m.slot);
        return post(true);
      }
      if (m.cmd === 'copy') return vscode.env.clipboard.writeText(state().commands[m.which === 1 ? 1 : 0]);
      if (m.cmd === 'auto') return vscode.commands.executeCommand('ma3.installBridge', { target, slot, osc: !ma2 });
      if (m.cmd === 'run') {
        if (editor) await vscode.window.showTextDocument(editor.document, editor.viewColumn);
        return vscode.commands.executeCommand('ma3.runOnConsole');
      }
    });
    panel.webview.html = connectHtml(require('crypto').randomBytes(16).toString('hex'), target, slot);
    return panel;
  }
  let monitor = null;
  const stopMonitor = () => {
    if (monitor) monitor.close();
    monitor = null;
  };
  context.subscriptions.push(
    { dispose: stopMonitor },
    vscode.commands.registerCommand('ma3.telnet.send', async (cmdArg) => {
      const cmd = typeof cmdArg === 'string' ? cmdArg : await vscode.window.showInputBox({ prompt: 'Console command line command', placeHolder: 'Go+ Executor 1' });
      if (!cmd || !cmd.trim()) return null;
      if (!(await confirmRisky([cmd]))) return null;
      return sendLines([cmd.trim()]);
    }),
    vscode.commands.registerCommand('ma3.telnet.sendSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return null;
      const sel = editor.selection;
      const text = sel.isEmpty ? editor.document.lineAt(sel.active.line).text : editor.document.getText(sel);
      const cmds = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(--|#)/.test(l));
      if (!cmds.length) return vscode.window.showWarningMessage('No command lines selected.');
      if (cmds.length > 1) {
        const pick = await vscode.window.showWarningMessage(`Send ${cmds.length} lines to the console as commands?`, { modal: true }, 'Send');
        if (pick !== 'Send') return null;
      }
      if (!(await confirmRisky(cmds))) return null;
      return sendLines(cmds);
    }),
    vscode.commands.registerCommand('ma3.telnet.setPassword', async () => {
      const pw = await vscode.window.showInputBox({ prompt: 'Password of the console user profile (leave empty if it has none)', password: true });
      if (pw === undefined) return;
      if (pw) await context.secrets.store('ma3.telnet.password', pw);
      else await context.secrets.delete('ma3.telnet.password');
      vscode.window.setStatusBarMessage(pw ? 'Telnet password stored' : 'Telnet password cleared', 3000);
    }),
    vscode.commands.registerCommand('ma3.telnet.monitor', async () => {
      stopMonitor();
      telnetOut.show(true);
      try {
        // On connect the console replays its whole log (hundreds of lines): show only the tail of that.
        const backlog = [];
        let live = false;
        setTimeout(() => {
          live = true;
          if (backlog.length > 20) telnetOut.appendLine(`[monitor] ... ${backlog.length - 20} earlier lines skipped`);
          for (const l of backlog.slice(-20)) telnetOut.appendLine(`[monitor] ${l}`);
          backlog.length = 0;
        }, 900);
        monitor = await listen({
          host: userOnlySetting('telnet.host'),
          allowInsecureRemote: userOnlySetting('telnet.allowInsecureRemote') === true,
          port: cfg().get('telnet.monitorPort'),
          onLine: (l) => (live ? telnetOut.appendLine(`[monitor] ${l}`) : backlog.push(l)),
          onClose: () => {
            telnetOut.appendLine('[monitor] closed');
            monitor = null;
          },
        });
        telnetOut.appendLine(`[monitor] listening on ${userOnlySetting('telnet.host')}:${cfg().get('telnet.monitorPort')} (System Monitor: Lua runtime errors and console messages)`);
      } catch (err) {
        telnetOut.appendLine(`[monitor] ${err.message}`);
        vscode.window.showErrorMessage(`Monitor failed: ${err.message}`);
      }
    }),
    vscode.commands.registerCommand('ma3.telnet.stopMonitor', () => {
      stopMonitor();
      vscode.window.setStatusBarMessage('Console monitor stopped', 3000);
    }),
    // Copies the LuaBridge plugin into the plugins folder and, on grandMA2, imports and starts it over Telnet.
    // Without options it opens the Connect page, which needs neither OSC nor Telnet. {auto: true}, a slot or osc runs the automatic way.
    vscode.commands.registerCommand('ma3.installBridge', async (opts = {}) => {
      if (!opts.auto && !opts.slot && !opts.osc) return openConnect(opts.target || lastTarget());
      if (opts.auto && !opts.target) opts.target = lastTarget();
      const ma2 = (opts.target || activeTarget()) === 'ma2';
      const names = ma2 ? ['LuaBridge_MA2.lua', 'LuaBridge_MA2.xml'] : ['LuaBridge.lua', 'LuaBridge.xml'];
      const dest = ma2 ? ma2PluginsFolder() : pluginsFolder();
      if (!dest) return vscode.window.showWarningMessage(`No plugins folder for ${ma2 ? 'grandMA2' : 'grandMA3'}; set ${ma2 ? 'ma3.ma2.pluginsPath' : 'ma3.pluginsPath'}.`);
      try {
        fs.mkdirSync(dest, { recursive: true });
        for (const n of names) fs.copyFileSync(path.join(context.extensionPath, 'bridge', n), path.join(dest, n));
      } catch (err) {
        return vscode.window.showErrorMessage(`Could not copy the LuaBridge plugin: ${err.message}`);
      }
      if (!ma2) {
        if (bridge.status(bridgeDirFor('ma3')).running) {
          notify(`LuaBridge files updated in ${dest}; the bridge is already running.`);
          return true;
        }
        // grandMA3 has no Telnet; OSC can import and start the plugin if OSC command input is already on.
        const pick = opts.osc || opts.auto ? 'Import over OSC' : await vscode.window.showInformationMessage(`LuaBridge copied to ${dest}. Import and start it over OSC (needs OSC command input already on), or do it by hand from the plugin pool?`, 'Import over OSC', 'By hand');
        if (pick !== 'Import over OSC') return null;
        const slot = opts.slot || (await vscode.window.showInputBox({ prompt: 'Plugin pool slot to import LuaBridge into (overwrites that slot)', value: String(cfg().get('bridge.slot') || 99), validateInput: (v) => (/^\d+$/.test(v) ? null : 'A slot number') }));
        if (!slot) return null;
        const sent = await sendOsc(reloadCommands('ma3', 'LuaBridge', slot), { note: false });
        if (!sent) return null;
        for (let i = 0; i < 30; i++) {
          if (bridge.status(bridgeDirFor('ma3')).running) {
            notify('LuaBridge is running; Run on Console now works for grandMA3.');
            return true;
          }
          await new Promise((r) => setTimeout(r, 500));
        }
        vscode.window.showWarningMessage('The commands were sent, but the LuaBridge did not start. OSC command input is probably off on the console. Paste the two lines of the Connect page into its command line instead.');
        return false;
      }
      // Importing again would restart the bridge (and, with a stray backup file around, add duplicates), so leave a running one alone.
      if (!opts.force && bridge.status(bridgeDirFor('ma2')).running) {
        notify('LuaBridge_MA2 files updated; the bridge is already running. Re-import it (or pass force) to load the new copy.');
        return true;
      }
      const slot = opts.slot || (await vscode.window.showInputBox({ prompt: 'Plugin pool slot to import LuaBridge_MA2 into (overwrites that slot)', value: String(cfg().get('bridge.slot') || 99), validateInput: (v) => (/^\d+$/.test(v) ? null : 'A slot number') }));
      if (!slot) return null;
      warnCollisions(dest, 'LuaBridge_MA2');
      const done = await sendLines(reloadCommands('ma2', 'LuaBridge_MA2', slot));
      if (!done || done.some((d) => d.errors.length)) return null;
      const dir = bridgeDirFor('ma2');
      for (let i = 0; i < 24; i++) {
        if (bridge.status(dir).running) {
          notify('LuaBridge_MA2 is running; Run on Console now works for grandMA2.');
          return true;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      vscode.window.showWarningMessage('The LuaBridge was imported but has not started. Look at the plugin in the pool and at the System Monitor.');
      return false;
    })
  );

  // ---- OSC to the grandMA3 command line (/cmd over UDP; the console never answers)
  const oscOptions = () => ({ host: cfg().get('osc.host'), port: cfg().get('osc.port'), prefix: cfg().get('osc.prefix'), gapMs: cfg().get('osc.gapMs') });
  // Sends commands and reports in the OSC panel. UDP gives no confirmation, so say what could not be checked.
  async function sendOsc(commands, { note = true } = {}) {
    const out = telnetOut;
    out.show(true);
    try {
      const opts = oscOptions();
      let status = null;
      const dir = bridgeDirFor('ma3');
      if (bridge.status(dir).running) {
        const r = await bridge.run(dir, oscStatusLua(), cfg().get('bridge.timeout'));
        status = r.ok ? parseOscStatus(r.returns) : null;
        if (status && !status.ready) {
          out.appendLine('osc: the console has OSC command input off; run "Enable OSC Command Input on Console" first.');
          vscode.window.showWarningMessage('OSC command input is off on the console. Run "Enable OSC Command Input on Console" first.');
          return 0;
        }
      }
      for (const c of commands) out.appendLine(`> osc ${opts.host}:${opts.port} ${c}`);
      const n = await sendCommands(commands, opts);
      if (note) out.appendLine(`  sent ${n} command${n === 1 ? '' : 's'} (OSC has no reply${status ? '' : '; the bridge is not running, so OSC input could not be checked'}).`);
      return n;
    } catch (err) {
      out.appendLine(`osc error: ${err.message}`);
      vscode.window.showErrorMessage(`OSC failed: ${err.message}`);
      return 0;
    }
  }
  const oscStatusText = (s) => (s ? `input ${s.enabled ? 'on' : 'off'}, accepts ${s.preferredIp}, port ${s.port}, line 1 commands ${s.receiveCommand ? 'on' : 'off'}${s.prefix ? `, prefix ${s.prefix}` : ''}` : 'unreadable');
  async function oscConsole(luaFor, title) {
    const dir = bridgeDirFor('ma3');
    if (!bridge.status(dir).running) return vscode.window.showWarningMessage('The LuaBridge must be running on the grandMA3 console to change its OSC settings.');
    const r = await bridge.run(dir, luaFor(), cfg().get('bridge.timeout'));
    if (!r.ok) return vscode.window.showErrorMessage(`${title} failed: ${String(r.error).split('\n')[0]}`);
    const s = parseOscStatus(r.returns);
    telnetOut.appendLine(`osc: ${oscStatusText(s)}`);
    vscode.window.showInformationMessage(`OSC on the console: ${oscStatusText(s)}.`);
    return s;
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.osc.send', async (cmdArg) => {
      const cmd = typeof cmdArg === 'string' ? cmdArg : await vscode.window.showInputBox({ prompt: 'grandMA3 command line command (sent over OSC)', placeHolder: 'Go+ Executor 1' });
      if (!cmd || !cmd.trim()) return 0;
      if (!(await confirmRisky([cmd]))) return 0;
      return sendOsc([cmd.trim()]);
    }),
    vscode.commands.registerCommand('ma3.osc.sendSelection', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return 0;
      const sel = editor.selection;
      const text = sel.isEmpty ? editor.document.lineAt(sel.active.line).text : editor.document.getText(sel);
      const cmds = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(--|#)/.test(l));
      if (!cmds.length) return vscode.window.showWarningMessage('No command lines selected.');
      if (cmds.length > 1) {
        const pick = await vscode.window.showWarningMessage(`Send ${cmds.length} lines to the console as commands over OSC?`, { modal: true }, 'Send');
        if (pick !== 'Send') return 0;
      }
      if (!(await confirmRisky(cmds))) return 0;
      return sendOsc(cmds);
    }),
    vscode.commands.registerCommand('ma3.osc.setup', async (opts = {}) => {
      if (!opts.yes) {
        const pick = await vscode.window.showWarningMessage(
          'Turn on OSC command input on the grandMA3 console?',
          {
            modal: true,
            detail: 'This switches OSC input on, accepts the 127.0.0.0/8 range and lets OSC line 1 run /cmd messages. The console then listens on UDP port 8000 on all network interfaces, so other machines on the network can send it commands (including Lua) unless a firewall blocks the port. Use it on onPC with a throwaway show.',
          },
          'Enable'
        );
        if (pick !== 'Enable') return null;
      }
      return oscConsole(() => oscSetupLua(), 'OSC setup');
    }),
    vscode.commands.registerCommand('ma3.osc.disable', () => oscConsole(oscDisableLua, 'Disabling OSC'))
  );

  // ---- Start Here view
  const startChanged = new vscode.EventEmitter();
  const startState = () => {
    const ed = vscode.window.activeTextEditor;
    const manifest = ed ? pluginManifest(ed.document.fileName) : null;
    const target = manifest ? (manifestIsMa2(manifest) ? 'ma2' : 'ma3') : lastTarget();
    return { target, running: bridge.status(bridgeDirFor(target)).running, plugin: manifest ? path.basename(manifest, path.extname(manifest)) : '', lua: !!ed && ed.document.languageId === 'lua' };
  };
  let startKey = '';
  const refreshStart = () => {
    const key = JSON.stringify(startState());
    if (key !== startKey) startChanged.fire();
    startKey = key;
  };
  const startTimer = setInterval(refreshStart, 3000);
  context.subscriptions.push(
    startChanged,
    { dispose: () => clearInterval(startTimer) },
    vscode.window.onDidChangeActiveTextEditor(refreshStart),
    vscode.window.createTreeView('ma3.start', {
      treeDataProvider: {
        onDidChangeTreeData: startChanged.event,
        getChildren: (el) => (el ? el.children || [] : startItems(startState())),
        getTreeItem: (el) => {
          const item = new vscode.TreeItem(el.label, el.children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
          if (el.children) return item;
          item.iconPath = new vscode.ThemeIcon(el.icon);
          item.description = el.description;
          item.tooltip = el.tooltip;
          item.command = { command: el.command, title: el.label };
          return item;
        },
      },
    }),
    vscode.commands.registerCommand('ma3.beer', () => vscode.env.openExternal(vscode.Uri.parse(BEER_URL)))
  );

  // ---- definitions for the Lua language server (sumneko.lua): known globals, typed parameters, `Obj:` methods
  async function setupLanguageServer() {
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder) return vscode.window.showWarningMessage('Open a folder first; the definitions are written into it.');
    const root = folder.uri.fsPath;
    const stubsDir = path.join(root, '.vscode', 'grandma-stubs');
    try {
      fs.mkdirSync(stubsDir, { recursive: true });
      fs.writeFileSync(path.join(stubsDir, 'grandma3.lua'), ma3Stubs(index.api));
      fs.writeFileSync(path.join(stubsDir, 'grandma2.lua'), ma2Stubs());
      const luarc = path.join(root, '.luarc.json');
      const merged = mergeLuarc(fs.existsSync(luarc) ? fs.readFileSync(luarc, 'utf8') : '', {
        libraryDir: './.vscode/grandma-stubs',
        runtimeVersion: (['ma2', 'ma3'].includes(cfg().get('target')) ? cfg().get('target') : activeTarget()) === 'ma2' ? 'Lua 5.3' : 'Lua 5.4',
      });
      if (merged.error) {
        vscode.window.showWarningMessage(`Definitions written to .vscode/grandma-stubs. ${merged.error}`);
        return { stubsDir, luarc: false };
      }
      fs.writeFileSync(luarc, merged.text);
    } catch (err) {
      return vscode.window.showErrorMessage(`Could not write the definitions: ${err.message}`);
    }
    const hasLuaLs = !!vscode.extensions.getExtension('sumneko.lua');
    vscode.window.showInformationMessage(`Lua definitions for grandMA3 and grandMA2 written to .vscode/grandma-stubs and linked from .luarc.json.${hasLuaLs ? '' : ' Install the Lua language server (sumneko.lua) to use them.'}`);
    return { stubsDir, luarc: true };
  }
  context.subscriptions.push(vscode.commands.registerCommand('ma3.setupLanguageServer', setupLanguageServer));
  // Offer it once per workspace when the Lua language server is installed and the folder has Lua files.
  setTimeout(async () => {
    try {
      const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
      if (!folder || !vscode.extensions.getExtension('sumneko.lua') || context.workspaceState.get('stubsOffered')) return;
      const luarc = path.join(folder.uri.fsPath, '.luarc.json');
      if (fs.existsSync(luarc) && /grandma-stubs/.test(fs.readFileSync(luarc, 'utf8'))) return;
      if (!(await vscode.workspace.findFiles('**/*.lua', '**/node_modules/**', 1)).length) return;
      await context.workspaceState.update('stubsOffered', true);
      const pick = await vscode.window.showInformationMessage('Set up grandMA Lua definitions so Printf, Cmd, Root() and gma.* are known to the Lua language server?', 'Set up', 'Not now');
      if (pick === 'Set up') await setupLanguageServer();
    } catch (_) {
      /* an offer is never worth an error */
    }
  }, 4000);

  // ---- Lua tests (*.test.lua) run on the console through the bridge, shown in the Testing panel
  async function runLuaTestFile(fsPath) {
    const open = vscode.workspace.textDocuments.find((d) => d.fileName === fsPath);
    const text = open ? open.getText() : fs.readFileSync(fsPath, 'utf8');
    const target = targetOfFile(text, fsPath);
    const dir = bridgeDirFor(target);
    if (!bridge.status(dir).running) {
      return { target, results: [], output: [], error: `The LuaBridge isn't running on the ${target === 'ma2' ? 'grandMA2' : 'grandMA3'} console.` };
    }
    const r = await bridge.run(dir, buildRunLua(text), cfg().get('test.timeout'));
    return { target, results: r.ok ? parseResults(r.returns) : [], output: r.output || [], error: r.ok ? null : String(r.error).split(String.fromCharCode(10))[0] };
  }
  const luaTests = vscode.tests.createTestController('grandmaLua', 'grandMA Lua tests');
  context.subscriptions.push(luaTests);
  function addTestFile(uri) {
    let item = luaTests.items.get(uri.toString());
    if (!item) {
      item = luaTests.createTestItem(uri.toString(), vscode.workspace.asRelativePath(uri), uri);
      item.canResolveChildren = true;
      luaTests.items.add(item);
    }
    return item;
  }
  async function readTests(item) {
    let text = '';
    try {
      text = (await vscode.workspace.openTextDocument(item.uri)).getText();
    } catch (_) {
      return item.children.replace([]);
    }
    item.children.replace(
      discoverTests(text).map((t) => {
        const child = luaTests.createTestItem(`${item.id}#${t.name}`, t.name, item.uri);
        child.range = new vscode.Range(t.line, 0, t.line, 0);
        return child;
      })
    );
  }
  luaTests.resolveHandler = async (item) => {
    if (item) return readTests(item);
    for (const uri of await vscode.workspace.findFiles('**/*.test.lua', '**/node_modules/**')) addTestFile(uri);
  };
  const luaWatcher = vscode.workspace.createFileSystemWatcher('**/*.test.lua');
  context.subscriptions.push(
    luaWatcher,
    luaWatcher.onDidCreate((uri) => addTestFile(uri)),
    luaWatcher.onDidChange((uri) => {
      const item = luaTests.items.get(uri.toString());
      if (item) readTests(item);
    }),
    luaWatcher.onDidDelete((uri) => luaTests.items.delete(uri.toString()))
  );
  luaTests.createRunProfile(
    'Run on console',
    vscode.TestRunProfileKind.Run,
    async (request, token) => {
      const run = luaTests.createTestRun(request);
      const files = [];
      const pick = (item) => (item.parent ? pick(item.parent) : item);
      if (request.include) request.include.forEach((i) => files.includes(pick(i)) || files.push(pick(i)));
      else luaTests.items.forEach((i) => files.push(i));
      for (const file of files) {
        if (token.isCancellationRequested) break;
        await readTests(file);
        file.children.forEach((c) => run.started(c));
        run.started(file);
        try {
          const res = await runLuaTestFile(file.uri.fsPath);
          for (const line of res.output) run.appendOutput(`${line}\r\n`, undefined, file);
          if (res.error) {
            const msg = new vscode.TestMessage(res.error);
            file.children.forEach((c) => run.errored(c, msg));
            run.errored(file, msg);
            continue;
          }
          for (const t of res.results) {
            let child = null;
            file.children.forEach((c) => c.label === t.name && (child = c));
            if (!child) {
              child = luaTests.createTestItem(`${file.id}#${t.name}`, t.name, file.uri);
              file.children.add(child);
            }
            if (t.ok) run.passed(child, t.ms);
            else {
              const msg = new vscode.TestMessage(t.error);
              const line = errorLine(t.error);
              if (line !== null) msg.location = new vscode.Location(file.uri, new vscode.Position(line, 0));
              run.failed(child, msg, t.ms);
            }
          }
          file.children.forEach((c) => {
            if (!res.results.some((t) => t.name === c.label)) run.skipped(c);
          });
          run.passed(file);
        } catch (err) {
          const msg = new vscode.TestMessage(err.message);
          file.children.forEach((c) => run.errored(c, msg));
          run.errored(file, msg);
        }
      }
      run.end();
    },
    true
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.runLuaTests', async (fileArg) => {
      const file = typeof fileArg === 'string' ? fileArg : vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.fileName;
      if (!file) return vscode.window.showWarningMessage('Open a .test.lua file first.');
      telnetOut.show(true);
      telnetOut.appendLine(`> test ${path.basename(file)}`);
      try {
        const res = await runLuaTestFile(file);
        for (const l of res.output) telnetOut.appendLine(`  ${l}`);
        if (res.error) telnetOut.appendLine(`  error: ${res.error}`);
        for (const t of res.results) telnetOut.appendLine(`  ${t.ok ? 'pass' : 'FAIL'} ${t.name}${t.ok ? '' : `: ${t.error}`}`);
        const failed = res.results.filter((t) => !t.ok).length;
        telnetOut.appendLine(`  ${res.results.length - failed} passed, ${failed} failed`);
        return res;
      } catch (err) {
        telnetOut.appendLine(`  error: ${err.message}`);
        vscode.window.showErrorMessage(`Lua tests failed to run: ${err.message}`);
      }
    })
  );

  // ---- variables: workspace index, checks, completion, rename, refactoring, live view (lib/varFeatures.js)
  vars = varFeatures.register({
    vscode,
    context,
    cfg,
    targetOf,
    targetOfFile,
    bridge,
    bridgeDirFor,
    openSession,
    telnetOptions,
    onChange: () => vscode.workspace.textDocuments.forEach(refresh),
  });
  vscode.workspace.textDocuments.forEach(refresh);
  uxFeatures.register({ vscode, context, cfg, bridge, bridgeDirFor, targetOf, macroKind });

  // ---- Find Usages of Console Object: where Macro 12 / Preset 2.5 is named across the workspace (lib/objectUsages.js),
  // over the variable index's files, plus what the cached show holds under that number (no bridge call).
  let usageIndex = null;
  const editorTarget = () => {
    const ed = vscode.window.activeTextEditor;
    const k = ed && macroKind(ed.document.fileName, ed.document.getText());
    return k ? k.target : activeTarget();
  };
  async function showUsages(kind, no) {
    const obj = objectUsages.parseObject(kind, no);
    if (!obj) return vscode.window.showWarningMessage(`Not a console object: ${[kind, no].filter(Boolean).join(' ')}`);
    usageIndex = objectUsages.buildObjectIndex(
      vars.entries().map((e) => ({ file: e.file, text: e.text, target: e.scan.target })),
      usageIndex
    );
    const usages = objectUsages.findUsages(usageIndex, obj.kind, obj.no);
    const qp = vscode.window.createQuickPick();
    qp.title = objectUsages.showLine(showCaches[editorTarget()].data, obj.kind, obj.no) || undefined;
    qp.placeholder = `${usages.length} usage${usages.length === 1 ? '' : 's'} of ${obj.kind} ${obj.no}`;
    qp.matchOnDescription = true;
    qp.items = usages.map((u) => ({ label: `${vscode.workspace.asRelativePath(u.file)}:${u.line + 1}`, description: u.text, usage: u }));
    qp.onDidAccept(async () => {
      const u = qp.selectedItems[0] && qp.selectedItems[0].usage;
      qp.hide();
      if (u) await vscode.window.showTextDocument(vscode.Uri.file(u.file), { selection: new vscode.Range(u.line, u.col, u.line, u.col + u.len) });
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
    return usages;
  }
  context.subscriptions.push(
    // args {kind, no} (or {no: 'Preset 2.5'}) skip the prompts; the usages are returned for scripts
    vscode.commands.registerCommand('ma3.findObjectUsages', async (args) => {
      if (args && args.no !== undefined) return showUsages(args.kind, args.no);
      const kind = await vscode.window.showQuickPick(objectUsages.KINDS, { placeHolder: 'Console object kind' });
      if (!kind) return;
      const no = await vscode.window.showInputBox({ prompt: `${kind} number`, placeHolder: kind === 'Preset' ? '2.5' : '12', validateInput: (v) => (objectUsages.parseObject(kind, v) ? null : kind === 'Preset' ? 'type.number, e.g. 2.5' : 'a number') });
      if (no) return showUsages(kind, no);
    }),
    vscode.commands.registerCommand('ma3.findObjectUsagesAtCursor', async () => {
      const ed = vscode.window.activeTextEditor;
      const cmd = ed && vars.commandAt(ed.document, ed.selection.active);
      const offset = ed && ed.document.offsetAt(ed.selection.active);
      const abs = cmd && (cmd.segment ? (a) => toRaw(cmd.segment, a, 0).start : (a) => cmd.offset + a);
      const ref = cmd && objectUsages.refAt(cmd.text, cmd.target || targetOf(ed.document), offset, abs, { dynamic: cmd.dynamic });
      if (!ref) return vscode.window.showInformationMessage('Put the cursor on a console object reference (such as Macro 12) in a command string or macro line.');
      return showUsages(ref.kind, ref.no);
    })
  );

  // Replaces the API list (saved so it survives restarts), and re-checks every open file against it.
  function applyApi(api) {
    fs.mkdirSync(context.globalStorageUri.fsPath, { recursive: true });
    fs.writeFileSync(path.join(context.globalStorageUri.fsPath, 'api.json'), JSON.stringify(api));
    index = buildIndex(api);
    vscode.workspace.textDocuments.forEach(refresh);
  }

  // ---- refresh API from a HelpLua dump
  context.subscriptions.push(
    vscode.commands.registerCommand('ma3.importHelpLua', async (fileArg) => {
      const pick =
        typeof fileArg === 'string'
          ? [vscode.Uri.file(fileArg)]
          : await vscode.window.showOpenDialog({
              canSelectMany: false,
              defaultUri: vscode.Uri.file(path.join(path.dirname(path.dirname(path.dirname(pluginsFolder() || '.'))), 'grandMA3_lua_functions.txt')),
              filters: { Text: ['txt'] },
              title: 'grandMA3_lua_functions.txt (run HelpLua on the console to create it)',
            });
      if (!pick) return;
      const api = parseHelpLua(fs.readFileSync(pick[0].fsPath, 'utf8'));
      if (api.global.length === 0) return vscode.window.showErrorMessage('No API functions found in that file.');
      applyApi(api);
      notify(`Loaded ${api.global.length} global and ${api.object.length} object functions.`);
    }),
    // Rebuilds the API list from the running grandMA3 console (GetApiDescriptor), no HelpLua file needed.
    vscode.commands.registerCommand('ma3.updateApiFromConsole', async () => {
      const dir = bridgeDirFor('ma3');
      if (!bridge.status(dir).running) return vscode.window.showWarningMessage('The LuaBridge must be running on the grandMA3 console to read its API.');
      try {
        const r = await bridge.run(dir, ma3ApiLua(), 10);
        if (!r.ok) throw new Error(String(r.error).split('\n')[0]);
        const api = parseMa3Api(r.returns);
        if (api.global.length < 50 || api.object.length < 50) throw new Error(`The console returned only ${api.global.length} global and ${api.object.length} object functions.`);
        const diff = diffApi(index.api, api);
        applyApi(api);
        telnetOut.show(true);
        telnetOut.appendLine(`api: read ${api.global.length} global and ${api.object.length} object functions from the console.`);
        for (const [label, list] of [['added', diff.added], ['removed', diff.removed], ['changed', diff.changed]]) if (list.length) telnetOut.appendLine(`  ${label}: ${list.join(', ')}`);
        const regen = fs.existsSync(path.join(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '', '.vscode', 'grandma-stubs', 'grandma3.lua'));
        if (regen) await setupLanguageServer();
        vscode.window.showInformationMessage(`API updated from the console: ${api.global.length} global and ${api.object.length} object functions (${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed).`);
        return { api, diff };
      } catch (err) {
        vscode.window.showErrorMessage(`API update failed: ${err.message}`);
      }
    }),
    // grandMA2: compares the curated gma.* list with what the console really has.
    vscode.commands.registerCommand('ma3.checkMa2Api', async () => {
      const dir = bridgeDirFor('ma2');
      if (!bridge.status(dir).running) return vscode.window.showWarningMessage('The LuaBridge_MA2 plugin must be running on the grandMA2 console. Use Connect Step by Step (Install the LuaBridge).');
      try {
        const r = await bridge.run(dir, ma2WalkLua(), 10);
        if (!r.ok) throw new Error(String(r.error).split('\n')[0]);
        const walk = parseMa2Walk(r.returns);
        const gaps = ma2Gaps(walk);
        telnetOut.show(true);
        telnetOut.appendLine(`ma2 api: the console has ${walk.functions.length} gma functions; the list has ${walk.functions.length - gaps.missing.length} of them.`);
        if (gaps.missing.length) telnetOut.appendLine(`  on the console but not in the list: ${gaps.missing.join(', ')}`);
        if (gaps.notOnConsole.length) telnetOut.appendLine(`  in the list but not on this console: ${gaps.notOnConsole.join(', ')}`);
        vscode.window.showInformationMessage(`grandMA2 API check: ${gaps.missing.length} functions missing from the list, ${gaps.notOnConsole.length} listed ones absent from this console. Details in the grandMA Console panel.`);
        return { walk, gaps };
      } catch (err) {
        vscode.window.showErrorMessage(`MA2 API check failed: ${err.message}`);
      }
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
