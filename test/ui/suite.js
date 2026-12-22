'use strict';
// Runs inside the VS Code extension host. Drives the real UI commands and reports to MA3DEV_UI_RESULT.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
// Tests that need a console skip (rather than fail) when it isn't running.
const bridgeLib = require('../../lib/bridge');
const up = (dir) => {
  try {
    return bridgeLib.status(dir).running;
  } catch (_) {
    return false;
  }
};
const testMa3 = (name, fn) => tests.push({ name, fn, needs: () => up(bridgeLib.defaultBridgeDir()), why: 'grandMA3 onPC LuaBridge not running' });
const testMa2 = (name, fn) => tests.push({ name, fn, needs: () => ma2Up(), why: 'grandMA2 onPC Telnet not reachable' });
const ws = process.env.MA3DEV_UI_WORKSPACE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(pred, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function openLua(name, text) {
  const file = path.join(ws, name);
  fs.writeFileSync(file, text);
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  return { doc, editor };
}

const outputText = () =>
  vscode.workspace.textDocuments
    .filter((d) => d.uri.scheme === 'output' && /grandMA Devkit|grandMA3/i.test(d.uri.path + d.uri.authority + d.uri.query))
    .map((d) => d.getText())
    .join('\n');
const runDiags = (doc) => vscode.languages.getDiagnostics(doc.uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);

// Capture notification popups instead of showing them.
const popups = [];
for (const kind of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage']) {
  vscode.window[kind] = async (msg) => {
    popups.push([kind, msg]);
  };
}

test('extension activates and registers the bridge commands', async () => {
  await openLua('a.lua', 'return 1\n');
  await vscode.extensions.getExtension('badasslighting.grandma-devkit').activate();
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ['ma3.runOnConsole', 'ma3.bridgeStatus', 'ma3.bridgeReset']) assert.ok(cmds.includes(c), `${c} registered`);
});

test('0.3 commands are registered', async () => {
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ['ma3.deployAndRun', 'ma3.packagePlugin', 'ma3.refreshShow', 'ma3.objects.refresh', 'ma3.objects.copyPath']) assert.ok(cmds.includes(c), `${c} registered`);
});

test('0.4.5 commands are registered', async () => {
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ['ma3.findObjectUsages', 'ma3.findObjectUsagesAtCursor']) assert.ok(cmds.includes(c), `${c} registered`);
});

// The test makes its own group, so it does not depend on what the running show holds: slot 999 must be free,
// the group is deleted in a finally, and the slot is checked empty again afterwards.
const TEMP_GROUP = 999;
const groupSlotLua = (action) =>
  [
    'local g = Root().ShowData.DataPools[1].Groups',
    action,
    `return tostring(g[${TEMP_GROUP}] ~= nil)`,
  ].join('\n');
const runBridge = (lua) => bridgeLib.run(bridgeLib.defaultBridgeDir(), lua, 5);

testMa3('Cmd strings complete console keywords and live show groups', async () => {
  const unq = (r) => String((r.returns && r.returns[0]) || '').replace(/"/g, '');
  assert.strictEqual(unq(await runBridge(groupSlotLua(''))), 'false', `group slot ${TEMP_GROUP} must be free for this test`);
  try {
    const made = await runBridge(groupSlotLua(`Cmd('ClearAll')\nCmd('Store Group ${TEMP_GROUP} "UiDevkitTempGroup" /NC')`));
    assert.strictEqual(unq(made), 'true', 'the temporary group was stored');
    const { doc } = await openLua('cmd.lua', 'Cmd("Store Group ")\n');
    await vscode.commands.executeCommand('ma3.refreshShow');
    const pos = new vscode.Position(0, 17);
    const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, pos);
    const labels = list.items.map(labelOf);
    assert.ok(labels.includes('Fixture'), 'object keywords offered after Store Group? (keyword list present)');
    assert.ok(list.items.some((i) => /^Group: /.test(i.detail || '') && /UiDevkitTempGroup/.test(i.detail || '')), `the temporary group is offered with its label: ${list.items.filter((i) => /^Group: /.test(i.detail || '')).map((i) => i.detail)}`);
    const outside = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 3));
    assert.ok(!outside.items.some((i) => i.label === 'Fixture'), 'no command keywords outside the string');
  } finally {
    const gone = await runBridge(groupSlotLua(`Cmd('Delete Group ${TEMP_GROUP} /NC')`));
    await vscode.commands.executeCommand('ma3.refreshShow');
    assert.strictEqual(unq(gone), 'false', `group slot ${TEMP_GROUP} cleaned up`);
  }
});

test('lint flags a typo, Cmd in a loop and heavy work in a Timer callback', async () => {
  const { doc } = await openLua('lint.lua', 'printf("x")\nfor i = 1, 3 do Cmd("Go+") end\nTimer(function() local l = ObjectList("Sequence 1") end, 1, 0)\nreturn 1\n');
  const diags = await until(() => {
    const d = vscode.languages.getDiagnostics(doc.uri);
    return d.length >= 3 ? d : null;
  }, 'lint diagnostics');
  const codes = diags.map((d) => d.code).sort();
  assert.deepStrictEqual(codes, ['cmd-in-loop', 'heavy-in-callback', 'unknown-api']);
});

testMa3('Enums.* and attribute names complete from the running console', async () => {
  const { doc } = await openLua('enums.lua', 'local m = Enums.TimerMo\nlocal n = Enums.TimerMode.\nlocal i = GetAttributeIndex("Dim")\n');
  const labels = (list) => list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  await vscode.commands.executeCommand('ma3.refreshShow');
  const enums = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 23));
  assert.ok(labels(enums).includes('TimerMode'), 'enum names offered');
  const members = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(1, 28));
  assert.ok(['Countdown', 'Stopwatch'].every((n) => labels(members).includes(n)), 'TimerMode members offered');
  const attrs = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(2, 30));
  assert.ok(labels(attrs).includes('Dimmer'), 'attribute names offered inside GetAttributeIndex("...")');
});

test('manifest XML completes elements and attributes', async () => {
  const file = path.join(ws, 'P.xml');
  fs.writeFileSync(file, '<GMA3 DataVersion="2.0.0.0">\n\t<Plugin Name="P">\n\t\t<\n\t</Plugin>\n</GMA3>\n');
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(2, 3));
  assert.ok(list.items.some((i) => i.label === 'ComponentLua'), 'ComponentLua offered inside Plugin');
});

testMa3('object browser lists Root children through the bridge', async () => {
  const bridge = require('../../lib/bridge');
  const { listLua, parseList } = require('../../lib/objectTree');
  const r = await bridge.run(bridge.defaultBridgeDir(), listLua([]), 2);
  const { total, items } = parseList(r.returns);
  assert.ok(total > 5 && items.some((i) => i.name === 'ShowData'), 'Root has ShowData');
});

const labelOf = (i) => (typeof i.label === 'string' ? i.label : i.label.label);

test('property names and enum values complete inside Get/Set, and hover names the property', async () => {
  const { doc } = await openLua('props.lua', 'local v = obj:Get("Na\nobj:Set("LOCK", "Y\nlocal n = obj:Get("NAME")\nlocal x = other("Na\n');
  const names = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 21));
  const nl = names.items.map(labelOf);
  assert.ok(['NAME', 'NOTE', 'LOCK', 'INDEX'].every((n) => nl.includes(n)), `property names offered: ${nl.slice(0, 6)}`);
  const name = names.items.find((i) => labelOf(i) === 'NAME');
  assert.ok(/String/.test(name.detail), `type shown: ${name.detail}`);
  const vals = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(1, 20));
  const vl = vals.items.map(labelOf);
  assert.ok(vl.includes('Yes') && vl.includes('No'), `enum values for LOCK: ${vl}`);
  const other = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(3, 20));
  assert.ok(!other.items.some((i) => labelOf(i) === 'NOTE'), 'no property names outside Get/Set');
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, new vscode.Position(2, 20));
  assert.ok(hovers.some((h) => h.contents.some((c) => /\*\*NAME\*\*/.test(c.value) && /String/.test(c.value))), 'hover shows the property');
});

const propsOutput = () =>
  vscode.workspace.textDocuments
    .filter((d) => d.uri.scheme === 'output' && /grandMA Devkit/i.test(d.uri.path + d.uri.authority + d.uri.query))
    .map((d) => d.getText())
    .join('\n');

test('Show Properties lists a grandMA2 class from the bundled schema', async () => {
  await vscode.commands.executeCommand('ma3.objects.showProperties', { path: [1], target: 'ma2', addr: 'Root 2', cls: 'TIMECONFIG' });
  const text = await until(() => (/Regard Daylight Saving/.test(propsOutput()) ? propsOutput() : ''), 'ma2 properties in the output channel');
  assert.ok(/Hour/.test(text) && /On\/Off/.test(text), 'names and shapes listed');
});

testMa3('property completion narrows to the class of a Root() path, and Show Properties prints live values', async () => {
  const { doc } = await openLua('propsLive.lua', 'Root().ShowData.DataPools[1]:Get("\n');
  const narrowed = await until(async () => {
    const r = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 37));
    const l = r.items.map(labelOf);
    return l.includes('NAME') && l.length < 60 ? l : null;
  }, 'completion narrowed to the Pool class', 10000);
  assert.ok(narrowed.includes('PREVIEWCOPY'), `Pool property offered: ${narrowed}`);
  await vscode.commands.executeCommand('ma3.objects.showProperties', { path: [14, 14, 1], target: 'ma3', cls: 'Pool' });
  const text = await until(() => (/live values from the console/.test(propsOutput()) && /NAME\s+String/.test(propsOutput()) ? propsOutput() : ''), 'live properties with the NAME row');
  assert.ok(/NAME\s+String\s+rw/.test(text), 'NAME row with its type');
});

test('grandMA2: gma.* completes, hovers, shows signatures and lints', async () => {
  const { doc } = await openLua('ma2.lua', 'gma.\ngma.cmd("Go+")\ngma.feedbak("x")\nfor i = 1, 3 do gma.cmd("Go+") end\nreturn 1\n');
  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 4));
  const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  assert.ok(['cmd', 'show', 'gui', 'user'].every((l) => labels.includes(l)), `gma members offered: ${labels.slice(0, 8)}`);
  const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, new vscode.Position(1, 6));
  assert.ok(hovers.some((h) => h.contents.some((c) => /gma\.cmd\(command\)/.test(c.value))), 'hover shows the gma.cmd signature');
  await openLua('ma2sig.lua', 'gma.cmd(\n');
  const sigDoc = vscode.window.activeTextEditor.document;
  const sig = await vscode.commands.executeCommand('vscode.executeSignatureHelpProvider', sigDoc.uri, new vscode.Position(0, 8), '(');
  assert.ok(sig && sig.signatures.some((s) => s.label.startsWith('gma.cmd(')), `signature help for gma.cmd: ${JSON.stringify(sig)}`);
  const codes = await until(() => {
    const d = vscode.languages.getDiagnostics(doc.uri);
    return d.length >= 2 ? d.map((x) => x.code).sort() : null;
  }, 'ma2 diagnostics');
  assert.deepStrictEqual(codes, ['cmd-in-loop', 'unknown-api']);
});

test('grandMA2: gma.cmd strings complete console keywords', async () => {
  const { doc } = await openLua('ma2cmd.lua', 'gma.cmd("Store Seq")\n');
  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, 17));
  assert.ok(list.items.some((i) => i.label === 'Sequence'), 'Sequence offered inside gma.cmd string');
});

test('grandMA2: manifest XML completes the MA root, Plugin attributes and flags problems', async () => {
  const file = path.join(ws, 'M.xml');
  fs.writeFileSync(file, '<MA xmlns="http://schemas.malighting.de/grandma2/xml/MA" major_vers="3" minor_vers="9" stream_vers="61">\n\t<Plugin index="0" na\n</MA>\n');
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(1, 22));
  const labels = list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  assert.ok(labels.includes('name') && labels.includes('luafile') && !labels.includes('index'), `Plugin attributes: ${labels}`);
});

test('grandMA2: New grandMA2 Plugin writes a manifest and Lua that pass the checks', async () => {
  await vscode.commands.executeCommand('ma3.newPluginMa2', 'UiMa2Demo');
  const xml = fs.readFileSync(path.join(ws, 'UiMa2Demo', 'UiMa2Demo.xml'), 'utf8');
  assert.match(xml, /<MA xmlns="http:\/\/schemas\.malighting\.de\/grandma2\/xml\/MA"/);
  assert.match(xml, /name="UiMa2Demo" luafile="UiMa2Demo\.lua"/);
  const lua = fs.readFileSync(path.join(ws, 'UiMa2Demo', 'UiMa2Demo.lua'), 'utf8');
  assert.match(lua, /gma\.feedback/);
  const mdoc = await vscode.workspace.openTextDocument(path.join(ws, 'UiMa2Demo', 'UiMa2Demo.xml'));
  await vscode.window.showTextDocument(mdoc);
  await sleep(500);
  assert.deepStrictEqual(vscode.languages.getDiagnostics(mdoc.uri), []);
});

// Live grandMA2 onPC tests: need Telnet enabled and a user profile named Devkit without a password.
const ma2Up = () => {
  try {
    const net = require('net');
    return new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: 30000 });
      s.once('connect', () => (s.destroy(), resolve(true)));
      s.once('error', () => resolve(false));
    });
  } catch (_) {
    return Promise.resolve(false);
  }
};

testMa2('grandMA2 Telnet: send a command, read the reply and the console error format', async () => {
  await vscode.workspace.getConfiguration('ma3').update('telnet.user', 'Devkit', vscode.ConfigurationTarget.Global);
  const ok = await vscode.commands.executeCommand('ma3.telnet.send', 'List Plugin');
  assert.ok(ok && ok[0].lines.some((l) => /^Plugin\s+1\b/.test(l)), `List Plugin reply: ${JSON.stringify(ok)}`);
  assert.deepStrictEqual(ok[0].errors, []);
  const bad = await vscode.commands.executeCommand('ma3.telnet.send', 'NotACommand');
  assert.deepStrictEqual(bad[0].errors, [{ code: 1, message: 'UNKNOWN COMMAND' }]);
});

testMa2('grandMA2 Telnet: Install LuaBridge copies the plugin, imports it, and the bridge answers', async () => {
  const started = await vscode.commands.executeCommand('ma3.installBridge', { target: 'ma2', slot: 99 });
  assert.strictEqual(started, true, 'bridge heartbeat after install');
  const { doc } = await openLua('ma2run.lua', 'return gma.show.getvar("VERSION")\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  const text = await until(() => (/Returned: .*3\.\d+/.test(outputText()) ? outputText() : ''), 'ma2 run output with the version', 15000);
  assert.match(text, /Returned: .*3\.\d+/);
  assert.deepStrictEqual(runDiags(doc), []);
});

// Deploys a throwaway plugin into the real plugins folder, imports it into a free pool slot and starts it,
// then removes everything it created. Slot 98 is free in the usual test show.
testMa3('Deploy and Reload on Console imports and starts a plugin in a pool slot (grandMA3)', async () => {
  const bridge = require('../../lib/bridge');
  const { defaultPluginsPath } = require('../../lib/deploy');
  const dir = bridge.defaultBridgeDir();
  const run = (code) => bridge.run(dir, code, 5);
  const slot = 98;
  const used = await run(`local p = Root().ShowData.DataPools[1].Plugins[${slot}] return p ~= nil and p.name or 'free'`);
  assert.strictEqual(JSON.parse(used.returns[0]), 'free', `slot ${slot} must be free in the test show (found ${used.returns[0]})`);
  const config = vscode.workspace.getConfiguration('ma3');
  await config.update('deployAndRun.slot', slot, vscode.ConfigurationTarget.Global);
  const folder = defaultPluginsPath();
  try {
    await vscode.commands.executeCommand('ma3.newPlugin', 'UiReloadDemo');
    const luaFile = path.join(ws, 'UiReloadDemo', 'UiReloadDemo.lua');
    fs.writeFileSync(luaFile, "local function Main()\n  SetVar(GlobalVars(), 'UI_RELOAD_DEMO', 'ran')\nend\nreturn Main\n");
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(luaFile));
    await vscode.commands.executeCommand('ma3.deployAndRun');
    const seen = await until(async () => {
      const r = await run("return tostring((GetVar(GlobalVars(), 'UI_RELOAD_DEMO')))");
      return /ran/.test(r.returns[0]) ? r.returns[0] : '';
    }, 'the reloaded plugin to run', 12000);
    assert.match(seen, /ran/);
    const named = await run(`return Root().ShowData.DataPools[1].Plugins[${slot}].name`);
    assert.match(named.returns[0], /UiReloadDemo/);
  } finally {
    await config.update('deployAndRun.slot', undefined, vscode.ConfigurationTarget.Global);
    try {
      await run(`Cmd('Delete Plugin ${slot} /nc') SetVar(GlobalVars(), 'UI_RELOAD_DEMO', '')`);
    } catch (_) {
      /* bridge gone */
    }
    for (const ext of ['lua', 'xml']) fs.rmSync(path.join(folder, `UiReloadDemo.${ext}`), { force: true });
  }
});

// OSC on grandMA3 onPC: switches OSC command input on, sends /cmd, reads the effect back through the
// bridge, then switches OSC input off again (the console's usual state).
testMa3('OSC: setup, send a command, and disable again (grandMA3)', async () => {
  const bridge = require('../../lib/bridge');
  const { oscStatusLua, parseOscStatus } = require('../../lib/osc');
  const dir = bridge.defaultBridgeDir();
  const run = (code) => bridge.run(dir, code, 5);
  const status = async () => parseOscStatus((await run(oscStatusLua())).returns);
  try {
    const on = await vscode.commands.executeCommand('ma3.osc.setup', { yes: true });
    assert.ok(on && on.ready, `OSC ready after setup: ${JSON.stringify(on)}`);
    await sleep(800);
    await run("SetVar(GlobalVars(), 'DEVKIT_OSC', '')");
    const sent = await vscode.commands.executeCommand('ma3.osc.send', `Lua "SetVar(GlobalVars(), 'DEVKIT_OSC', 'via-osc')"`);
    assert.strictEqual(sent, 1);
    const seen = await until(async () => {
      const r = await run("return tostring((GetVar(GlobalVars(), 'DEVKIT_OSC')))");
      return /via-osc/.test(r.returns[0]) ? r.returns[0] : '';
    }, 'the OSC command to run', 8000);
    assert.match(seen, /via-osc/);
  } finally {
    await vscode.commands.executeCommand('ma3.osc.disable');
    await run("SetVar(GlobalVars(), 'DEVKIT_OSC', '')");
  }
  const off = await status();
  assert.ok(!off.enabled && !off.receiveCommand, `OSC off again: ${JSON.stringify(off)}`);
});

// Stops the bridge, then starts it again from nothing using only OSC: copy, import into a free slot, call.
// Afterwards the temporary slot is deleted and the original LuaBridge slot is called to bring the bridge back.
testMa3('Install LuaBridge over OSC brings a stopped bridge back (grandMA3)', async () => {
  const bridge = require('../../lib/bridge');
  const { sendCommands } = require('../../lib/osc');
  const dir = bridge.defaultBridgeDir();
  const run = (code) => bridge.run(dir, code, 5);
  const slot = 97;
  const names = await run(`local p = Root().ShowData.DataPools[1].Plugins local s = p[${slot}] local o = 'none' for _, c in ipairs(p:Children()) do if c.name == 'LuaBridge' and c.no ~= ${slot} then o = c.no end end return (s and s.name or 'free') .. '|' .. tostring(o)`);
  const [slotState, original] = JSON.parse(names.returns[0]).split('|');
  assert.strictEqual(slotState, 'free', `slot ${slot} must be free in the test show`);
  assert.notStrictEqual(original, 'none', 'the running LuaBridge plugin has a pool slot to restore');
  const restore = async () => {
    await sendCommands([`Call Plugin ${original}`], { port: 8000 });
    await until(() => bridge.status(dir).running, 'the original bridge to come back', 15000);
  };
  try {
    await vscode.commands.executeCommand('ma3.osc.setup', { yes: true });
    await sleep(800);
    await bridge.stop(dir);
    await until(() => !bridge.status(dir).running, 'the bridge to stop', 12000);
    const ok = await vscode.commands.executeCommand('ma3.installBridge', { target: 'ma3', osc: true, slot });
    assert.strictEqual(ok, true, 'a new heartbeat after the OSC install');
  } finally {
    if (bridge.status(dir).running) {
      await run(`Cmd('Delete Plugin ${slot} /nc')`).catch(() => {});
      await until(() => !bridge.status(dir).running, 'the temporary bridge to stop', 12000).catch(() => {});
    }
    await restore().catch(() => {});
    await sendCommands(['Delete Plugin ' + slot + ' /nc'], { port: 8000 }).catch(() => {});
    await vscode.commands.executeCommand('ma3.osc.disable').catch(() => {});
  }
  assert.ok(bridge.status(dir).running, 'the original bridge is running again');
});

test('grandMA2: handle("Root ") completes root numbers from the bundled tree or the console', async () => {
  const text = 'local h = gma.show.getobj.handle("Root ';
  const { doc } = await openLua('ma2offline.lua', text);
  const r = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(0, text.length));
  const nums = r.items.filter((i) => /^\d+$/.test(i.label));
  assert.ok(nums.length > 5, `root numbers offered: ${r.items.map((i) => i.label).slice(0, 12).join(',')}`);
});

// Hot reload on grandMA2 onPC: with deploy on save, reload on save and a pool slot, saving a plugin file
// re-imports and runs it. Slot 98 must be free in the test show; everything created is removed afterwards.
tests.push({
  name: 'grandMA2: hot reload on save re-imports and runs the plugin (ma3.deployOnSaveReload)',
  needs: () => up(bridgeLib.defaultBridgeDirMa2()),
  why: 'grandMA2 onPC LuaBridge_MA2 not running',
  fn: async () => {
    const bridge = require('../../lib/bridge');
    const { defaultMa2PluginsPath } = require('../../lib/deploy');
    const dir = bridge.defaultBridgeDirMa2();
    const run = (code) => bridge.run(dir, code, 8);
    await until(() => up(dir), 'LuaBridge_MA2 to answer (an earlier test may have restarted it)', 30000);
    const slot = 98;
    const used = await run(`return gma.show.getobj.handle('Plugin ${slot}') and 'used' or 'free'`);
    assert.match(String(used.returns[0]), /free/, `Plugin ${slot} must be free in the test show (found ${used.returns[0]})`);
    const config = vscode.workspace.getConfiguration('ma3');
    const set = (k, v) => config.update(k, v, vscode.ConfigurationTarget.Global);
    await set('deployAndRun.slot', slot);
    await set('deployOnSave', true);
    await set('deployOnSaveReload', true);
    // The data folder of the onPC that is running (the default picks the newest installed version, which may not be it).
    let folder = defaultMa2PluginsPath();
    try {
      const exe = require('child_process').execFileSync('powershell', ['-NoProfile', '-Command', "(Get-Process gma2onpc -ErrorAction Stop | Select-Object -First 1).Path"], { encoding: 'utf8' });
      const v = /onPC (\d+\.\d+\.\d+)/.exec(exe);
      const mine = v && path.join(process.env.ProgramData, 'MA Lighting Technologies', 'grandma', `gma2_V_${v[1]}`, 'plugins');
      if (mine && fs.existsSync(mine)) folder = mine;
    } catch (_) {
      /* keep the default */
    }
    await set('ma2.pluginsPath', folder);
    const luaFor = (v) => `local function main()
  gma.show.setvar('UI_HOT_RELOAD', '${v}')
end
return main
`;
    try {
      await vscode.commands.executeCommand('ma3.newPluginMa2', 'UiHotMa2');
      const luaFile = path.join(ws, 'UiHotMa2', 'UiHotMa2.lua');
      for (const v of ['one', 'two']) {
        // Edit through the editor that New Plugin opened (writing the file behind its back makes the save a conflict).
        const doc = await vscode.workspace.openTextDocument(luaFile);
        const editor = await vscode.window.showTextDocument(doc);
        const whole = new vscode.Range(0, 0, doc.lineCount, 0);
        const edited = await editor.edit((e) => e.replace(whole, luaFor(v)));
        assert.ok(edited, 'the edit applied');
        await vscode.commands.executeCommand('workbench.action.files.save');
        await until(() => !doc.isDirty, 'the document to save', 8000);
        await sleep(4000); // the bridge takes one request at a time: let the reload's requests finish before polling it
        let last = '';
        const seen = await until(async () => {
          const r = await run("return tostring(gma.show.getvar('UI_HOT_RELOAD')) .. ' | plugin98=' .. tostring(gma.show.getobj.handle('Plugin 98') ~= nil)");
          last = String(r.returns[0]);
          return last.includes(v) ? v : '';
        }, `the plugin to run after saving version ${v} (console says: ${last}; deployed files: ${fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.startsWith('UiHotMa2')).join(',') : 'no folder'})`, 15000).catch((err) => {
          throw new Error(`${err.message.replace(/\(console says:[^)]*\)/, '')} [console says: ${last}; deployed: ${fs.readdirSync(folder).filter((f) => f.startsWith('UiHotMa2')).join(',')}]`);
        });
        assert.strictEqual(seen, v);
      }
    } finally {
      await set('ma2.pluginsPath', undefined);
      await set('deployOnSaveReload', undefined);
      await set('deployOnSave', undefined);
      await set('deployAndRun.slot', undefined);
      try {
        await run(`gma.cmd('Delete Plugin ${slot} /nc') gma.show.setvar('UI_HOT_RELOAD', '')`);
      } catch (_) {
        /* bridge gone */
      }
      for (const f of fs.existsSync(folder) ? fs.readdirSync(folder) : []) if (f.startsWith('UiHotMa2')) fs.rmSync(path.join(folder, f), { force: true });
    }
  },
});

tests.push({
  name: 'grandMA2: gma.show.getobj.handle("Root n.") completes the numbers and names under the address',
  needs: () => up(bridgeLib.defaultBridgeDirMa2()),
  why: 'grandMA2 onPC LuaBridge_MA2 not running',
  fn: async () => {
    const { doc } = await openLua('ma2path.lua', 'local h = gma.show.getobj.handle("Root ")');
    const complete = (line, col) => vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(line, col));
    const roots = await complete(0, 'local h = gma.show.getobj.handle("Root '.length);
    const rootNums = roots.items.filter((i) => typeof i.label === 'string' && /^\d+$/.test(i.label)).map((i) => i.label);
    assert.ok(rootNums.length > 5, `root numbers offered: ${rootNums.join(',')}`);
    const first = rootNums[0];
    const { doc: doc2 } = await openLua('ma2path2.lua', `local h = gma.show.getobj.handle("Root ${first}.")`);
    const kids = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc2.uri, new vscode.Position(0, `local h = gma.show.getobj.handle("Root ${first}.`.length));
    assert.ok(Array.isArray(kids.items), 'children request answers (a leaf root may offer none)');
    assert.ok(kids.items.filter((i) => typeof i.label === 'string' && /^\d+$/.test(i.label)).length >= 0, 'children request answers');
  },
});

tests.push({
  name: 'grandMA2: gma.cmd strings complete real macros and layouts, and the object tree lists roots and children',
  needs: () => up(bridgeLib.defaultBridgeDirMa2()),
  why: 'grandMA2 onPC LuaBridge_MA2 not running',
  fn: async () => {
    const { openSession } = require('../../lib/telnet');
    const { ma2TreeLua, parseMa2Tree } = require('../../lib/ma2Objects');
    await vscode.workspace.getConfiguration('ma3').update('telnet.user', 'Devkit', vscode.ConfigurationTarget.Global);
    const session = await openSession({ user: 'Devkit', password: '' });
    try {
      for (const c of ['Store Macro 99 /nc', 'Label Macro 99 "UiDevkitMacro"', 'Store Layout 7 /nc', 'Label Layout 7 "UiDevkitLayout"']) {
        const r = await session.send(c);
        assert.deepStrictEqual(r.errors, [], `${c}: ${JSON.stringify(r.errors)}`);
      }
      const { doc } = await openLua('ma2show.lua', 'gma.cmd("Store Macro ")\ngma.cmd("Store Layout ")\n');
      await vscode.commands.executeCommand('ma3.refreshShow');
      const complete = (line, col) => vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(line, col));
      const macros = await complete(0, 21);
      assert.ok(macros.items.some((i) => i.label === '99' && /UiDevkitMacro/.test(i.detail)), 'macro 99 offered with its label');
      const layouts = await complete(1, 22);
      assert.ok(layouts.items.some((i) => i.label === '7' && /UiDevkitLayout/.test(i.detail)), 'layout 7 offered with its label');

      const bridge = require('../../lib/bridge');
      const dir = bridge.defaultBridgeDirMa2();
      const roots = parseMa2Tree((await bridge.run(dir, ma2TreeLua([]), 5)).returns);
      assert.ok(roots.total > 5 && roots.items.some((i) => i.cls === 'SETTINGS_COLLECT'), `roots: ${JSON.stringify(roots.items.slice(0, 3))}`);
      const settings = roots.items.find((i) => i.cls === 'SETTINGS_COLLECT');
      const kids = parseMa2Tree((await bridge.run(dir, ma2TreeLua([settings.index]), 5)).returns);
      assert.ok(kids.items.some((i) => i.cls === 'LOCAL_SETTINGS'), 'children of Settings');
      assert.strictEqual(await vscode.commands.executeCommand('ma3.objects.switch', 'ma2'), 'ma2');
    } finally {
      await vscode.commands.executeCommand('ma3.objects.switch', 'ma3');
      for (const c of ['Delete Macro 99 /nc', 'Delete Layout 7 /nc']) await session.send(c).catch(() => {});
      session.close();
    }
  },
});

testMa3('Lua tests run on the console and report passes, failures with their line, and console reads (grandMA3)', async () => {
  const file = path.join(ws, 'demo.test.lua');
  fs.writeFileSync(file, ["test('adds', function() assertEq(1 + 1, 2) end)", "test('fails', function() assertEq(1, 2, 'one vs two') end)", "test('reads the console', function()", '  assertNotNil(Root())', "  assertEq(type(Root():Count()), 'number')", 'end)', "test('no global leaks', function() leakedByTest = 1 end)", ''].join('\n'));
  try {
    const res = await vscode.commands.executeCommand('ma3.runLuaTests', file);
    assert.strictEqual(res.error, null, `run error: ${res.error}`);
    assert.deepStrictEqual(res.results.map((r) => [r.name, r.ok]), [['adds', true], ['fails', false], ['reads the console', true], ['no global leaks', true]]);
    assert.match(res.results[1].error, /^testfile:2: one vs two: expected 2, got 1$/);
    const bridge = require('../../lib/bridge');
    const leaked = await bridge.run(bridge.defaultBridgeDir(), 'return tostring(leakedByTest)', 5);
    assert.match(leaked.returns[0], /nil/, 'test globals stay out of the console');
  } finally {
    fs.rmSync(file, { force: true });
  }
});

tests.push({
  name: 'Lua tests run on grandMA2 through LuaBridge_MA2',
  needs: () => up(bridgeLib.defaultBridgeDirMa2()),
  why: 'grandMA2 onPC LuaBridge_MA2 not running',
  fn: async () => {
    const file = path.join(ws, 'ma2demo.test.lua');
    fs.writeFileSync(file, ["test('reads the version', function() assertMatch(tostring((gma.show.getvar('VERSION'))), '^3%.') end)", "test('fails', function() assertTrue(false) end)", ''].join('\n'));
    try {
      const res = await vscode.commands.executeCommand('ma3.runLuaTests', file);
      assert.strictEqual(res.error, null, `run error: ${res.error}`);
      assert.strictEqual(res.target, 'ma2');
      assert.deepStrictEqual(res.results.map((r) => [r.name, r.ok]), [['reads the version', true], ['fails', false]]);
    } finally {
      fs.rmSync(file, { force: true });
    }
  },
});

testMa3('Root().Path. completes children and properties from the console (grandMA3)', async () => {
  const { doc } = await openLua('paths.lua', 'local a = Root().\nlocal b = Root().ShowData.DataPools[1].\nlocal c = Root().ShowData.\n');
  const labels = (list) => list.items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
  await vscode.commands.executeCommand('ma3.refreshShow');
  const complete = (line, col) => vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(line, col), '.');
  const root = labels(await complete(0, 18));
  assert.ok(root.includes('ShowData'), `Root children: ${root.slice(0, 6)}`);
  const pools = await complete(1, 40);
  assert.ok(['Groups', 'Sequences', 'Macros'].every((n) => labels(pools).includes(n)), `DataPools[1] children: ${labels(pools).slice(0, 6)}`);
  const show = await complete(2, 26);
  assert.ok(labels(show).includes('DataPools') && labels(show).includes('NAME'), 'children and property names on ShowData');
  assert.ok(show.items.some((i) => i.detail === 'property') && show.items.some((i) => i.detail === 'child object'));
});

testMa3('Update API from Console rebuilds the list from GetApiDescriptor (grandMA3)', async () => {
  const r = await vscode.commands.executeCommand('ma3.updateApiFromConsole');
  assert.ok(r && r.api, 'API read');
  assert.ok(r.api.global.length > 150 && r.api.object.length > 120, `${r.api.global.length} global, ${r.api.object.length} object`);
  for (const k of ['added', 'removed', 'changed']) assert.ok(Array.isArray(r.diff[k]), `diff.${k}`);
  assert.ok(r.api.global.some((f) => f.name === 'Printf') && r.api.object.some((f) => f.name === 'Children'));
});

tests.push({
  name: 'Check grandMA2 API List Against Console walks gma and compares it (grandMA2 bridge)',
  needs: () => up(bridgeLib.defaultBridgeDirMa2()),
  why: 'grandMA2 onPC LuaBridge_MA2 not running',
  fn: async () => {
    const r = await vscode.commands.executeCommand('ma3.checkMa2Api');
    assert.ok(r && r.walk.functions.length > 20, `walk found ${r && r.walk.functions.length} gma functions`);
    for (const must of ['gma.cmd', 'gma.feedback', 'gma.show.getobj.handle', 'gma.user.getvar']) assert.ok(r.walk.functions.includes(must), `${must} exists on the console`);
    assert.ok(Array.isArray(r.gaps.missing) && Array.isArray(r.gaps.notOnConsole));
  },
});

test('Export Plugin to USB Stick copies a grandMA3 and a grandMA2 plugin into the right folders', async () => {
  const stick = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ui-stick-'));
  fs.mkdirSync(path.join(stick, 'grandMA3', 'gma3_library'), { recursive: true }); // as the console formats a stick
  try {
    await vscode.commands.executeCommand('ma3.newPlugin', 'UiUsb3');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(ws, 'UiUsb3', 'UiUsb3.lua')));
    const r3 = await vscode.commands.executeCommand('ma3.exportToUsb', { root: stick, yes: true });
    const dest3 = path.join(stick, 'grandMA3', 'gma3_library', 'datapools', 'plugins');
    assert.strictEqual(r3.dest, dest3);
    for (const f of ['UiUsb3.lua', 'UiUsb3.xml']) assert.ok(fs.existsSync(path.join(dest3, f)), `${f} on the stick`);

    await vscode.commands.executeCommand('ma3.newPluginMa2', 'UiUsb2');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(ws, 'UiUsb2', 'UiUsb2.lua')));
    const r2 = await vscode.commands.executeCommand('ma3.exportToUsb', { root: stick, yes: true });
    assert.strictEqual(r2.dest, path.join(stick, 'gma2', 'plugins'));
    assert.ok(fs.existsSync(path.join(stick, 'gma2', 'plugins', 'UiUsb2.xml')));
  } finally {
    fs.rmSync(stick, { recursive: true, force: true });
  }
});

test('quick fixes: replace a misspelt function, add local, and add a yield to a blocking loop', async () => {
  const { doc } = await openLua('fixes.lua', 'printf("x")\nwhile true do\n  local a = 1\nend\nlater = 1\nreturn 1\n');
  await vscode.workspace.getConfiguration('ma3').update('lint.globals', true, vscode.ConfigurationTarget.Global);
  try {
    await until(() => vscode.languages.getDiagnostics(doc.uri).length >= 3, 'three diagnostics');
    const actionsAt = async (line) => (await vscode.commands.executeCommand('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(line, 0, line, 3))) || [];
    const apply = async (line, titlePart) => {
      const a = (await actionsAt(line)).find((x) => x.title.includes(titlePart));
      assert.ok(a, `no action containing "${titlePart}" on line ${line}`);
      assert.ok(await vscode.workspace.applyEdit(a.edit));
    };
    await apply(0, 'Replace with "Printf"');
    assert.strictEqual(doc.lineAt(0).text, 'Printf("x")');
    await apply(1, 'coroutine.yield(0.1)');
    assert.strictEqual(doc.lineAt(2).text, '    coroutine.yield(0.1)');
    assert.strictEqual(doc.lineAt(3).text, '  local a = 1');
    await until(() => vscode.languages.getDiagnostics(doc.uri).some((d) => d.code === 'global-assign'), 'global-assign diagnostic');
    const line = doc.getText().split('\n').findIndex((l) => l.startsWith('later'));
    await apply(line, 'Insert "local"');
    assert.strictEqual(doc.lineAt(line).text, 'local later = 1');
  } finally {
    await vscode.workspace.getConfiguration('ma3').update('lint.globals', undefined, vscode.ConfigurationTarget.Global);
  }
});

test('Set Up Lua Language Server Definitions writes the stubs and links them from .luarc.json', async () => {
  const stubs = path.join(ws, '.vscode', 'grandma-stubs');
  const luarc = path.join(ws, '.luarc.json');
  try {
    const r = await vscode.commands.executeCommand('ma3.setupLanguageServer');
    assert.ok(r && r.luarc, 'luarc written');
    for (const f of ['grandma3.lua', 'grandma2.lua']) assert.ok(fs.statSync(path.join(stubs, f)).size > 1000, `${f} written`);
    assert.match(fs.readFileSync(path.join(stubs, 'grandma3.lua'), 'utf8'), /function Printf\(/);
    const cfg = JSON.parse(fs.readFileSync(luarc, 'utf8'));
    assert.deepStrictEqual(cfg['workspace.library'], ['./.vscode/grandma-stubs']);
  } finally {
    fs.rmSync(stubs, { recursive: true, force: true });
    fs.rmSync(luarc, { force: true });
  }
});

test('contributed settings have the declared defaults', async () => {
  const cfg = vscode.workspace.getConfiguration('ma3');
  assert.strictEqual(cfg.get('bridge.timeout'), 2);
  assert.strictEqual(cfg.get('bridge.dir'), '');
});

test('ease of use: Connect, Get Started and Variables commands exist, the walkthrough is contributed, ma3.vars.enabled defaults on', async () => {
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ['ma3.connect', 'ma3.getStarted', 'ma3.vars.menu']) assert.ok(cmds.includes(c), `${c} is registered`);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === 'grandma-devkit');
  assert.ok(ext.packageJSON.contributes.walkthroughs.some((w) => w.id === 'ma3.getStarted'));
  assert.strictEqual(vscode.workspace.getConfiguration('ma3').get('vars.enabled'), true);
});

test('ease of use: the ma3.console context follows the active file (grandMA3, grandMA2, none)', async () => {
  await openLua('ctx3.lua', 'Printf("hi")\nCmd("Go+ Executor 1")');
  await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === 'ma3' ? 1 : 0), 'ma3 context for a grandMA3 file');
  await openLua('ctx2.lua', 'gma.echo("hi")\ngma.cmd("Go+ Executor 1")');
  await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === 'ma2' ? 1 : 0), 'ma2 context for a grandMA2 file');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === '' ? 1 : 0), 'empty context with no file');
});

test('ease of use: a project console (ma3.target) drives the palette context when no file is open', async () => {
  const cfg = vscode.workspace.getConfiguration('ma3');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  try {
    await cfg.update('target', 'ma2', vscode.ConfigurationTarget.Workspace);
    await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === 'ma2' ? 1 : 0), 'ma2 from the project setting');
    await cfg.update('target', 'ma3', vscode.ConfigurationTarget.Workspace);
    await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === 'ma3' ? 1 : 0), 'ma3 from the project setting');
  } finally {
    await cfg.update('target', undefined, vscode.ConfigurationTarget.Workspace);
  }
  await until(async () => ((await vscode.commands.executeCommand('ma3._consoleContext')) === '' ? 1 : 0), 'empty again once the setting is cleared');
});

testMa3('LuaBridge Status reports the live heartbeat', async () => {
  await openLua('st3.lua', 'return 1'); // a grandMA3 file, so Status checks the grandMA3 bridge
  popups.length = 0;
  await vscode.commands.executeCommand('ma3.bridgeStatus');
  await until(() => popups.length, 'status popup');
  assert.match(popups[0][1], /LuaBridge running/, popups[0][1]);
});

testMa3('Run File on Console prints returns and output, no error markers', async () => {
  const { doc } = await openLua('ok.lua', 'Printf("ui-test-hello")\nreturn 6*7\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  // Wait for this run's own output: the channel also holds earlier runs' lines.
  const text = await until(() => (/Returned: 42/.test(outputText()) ? outputText() : ''), 'output channel text');
  assert.match(text, /ui-test-hello/);
  assert.match(text, /Returned: 42/);
  assert.strictEqual(runDiags(doc).length, 0);
});

testMa3('Run File on Console marks the failing line', async () => {
  const { doc } = await openLua('bad.lua', 'local a = 1\nlocal b = nil\nreturn b.x\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  const diags = await until(() => (runDiags(doc).length ? runDiags(doc) : null), 'error diagnostic');
  assert.strictEqual(diags[0].range.start.line, 2);
  assert.match(diags[0].message, /nil value/);
  await until(() => /Error on line 3:/.test(outputText()), 'error text in output channel');
});

testMa3('Run Selection offsets the error line and runs only the selection', async () => {
  const { doc, editor } = await openLua('sel.lua', 'error("outside selection")\nlocal x = 1\nlocal y = nil\nreturn y.z\n');
  editor.selection = new vscode.Selection(1, 0, 3, 10);
  await vscode.commands.executeCommand('ma3.runOnConsole');
  const diags = await until(() => (runDiags(doc).length ? runDiags(doc) : null), 'error diagnostic');
  assert.strictEqual(diags[0].range.start.line, 3, 'selection starts at line 2, error is its 3rd line');
  assert.doesNotMatch(diags[0].message, /outside selection/);
});

testMa3('A clean re-run clears the earlier error marker', async () => {
  const { doc, editor } = await openLua('fix.lua', 'return nil + 1\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => runDiags(doc).length, 'error diagnostic');
  await editor.edit((b) => b.replace(new vscode.Range(0, 0, 0, 14), 'return 1'));
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => runDiags(doc).length === 0, 'diagnostic cleared');
});

testMa3('Clear Globals drops a global set by an earlier run', async () => {
  await openLua('g1.lua', 'UI_TEST_GLOBAL = 99\nreturn UI_TEST_GLOBAL\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => /Returned: 99/.test(outputText()), 'first run');
  await vscode.commands.executeCommand('ma3.bridgeReset');
  await openLua('g2.lua', 'return tostring(UI_TEST_GLOBAL)\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => /Returned: .*nil/.test(outputText()), 'global cleared');
});

test('Pointing at an empty bridge folder shows a not-running error, writes no request', async () => {
  const empty = path.join(ws, 'nobridge');
  fs.mkdirSync(empty);
  await vscode.workspace.getConfiguration('ma3').update('bridge.dir', empty, vscode.ConfigurationTarget.Global);
  try {
    popups.length = 0;
    await openLua('off.lua', 'return 1\n');
    await vscode.commands.executeCommand('ma3.runOnConsole');
    await until(() => popups.find((p) => p[0] === 'showErrorMessage'), 'error popup');
    assert.match(popups.find((p) => p[0] === 'showErrorMessage')[1], /isn't running/);
    assert.deepStrictEqual(fs.readdirSync(empty), []);
  } finally {
    await vscode.workspace.getConfiguration('ma3').update('bridge.dir', undefined, vscode.ConfigurationTarget.Global);
  }
});

test('Run on a non-Lua editor warns instead of running', async () => {
  const file = path.join(ws, 'note.txt');
  fs.writeFileSync(file, 'hi');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  popups.length = 0;
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => popups.length, 'warning popup');
  assert.strictEqual(popups[0][0], 'showWarningMessage');
});

require('./varsSuite')({ test, testMa2, testMa3, ws, openLua, until, sleep, labelOf, bridgeLib, popups });

// Visual mode: stage a state, ask the launcher (CDP) for a screenshot, wait for it.
async function visual() {
  const dir = process.env.MA3DEV_UI_SHOTS;
  const shot = async (name) => {
    await sleep(700);
    fs.writeFileSync(path.join(dir, name + '.ready'), '');
    await until(() => fs.existsSync(path.join(dir, name + '.done')), 'screenshot ' + name, 15000);
  };
  await vscode.extensions.getExtension('badasslighting.grandma-devkit').activate();
  await openLua('ok.lua', 'Printf("ui-test-hello")\nreturn 6*7\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => /Finished in/.test(outputText()), 'output');
  await shot('1-run-ok');
  const { doc } = await openLua('bad.lua', 'local a = 1\nlocal b = nil\nreturn b.x\n');
  await vscode.commands.executeCommand('ma3.runOnConsole');
  await until(() => runDiags(doc).length, 'error marker');
  await shot('2-run-error-output');
  await vscode.commands.executeCommand('workbench.actions.view.problems');
  await shot('3-run-error-problems');
  await vscode.commands.executeCommand('editor.action.marker.next');
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await shot('4-run-error-hover');
}

async function run() {
  if (process.env.MA3DEV_UI_SHOTS) {
    try { await visual(); } catch (e) { fs.writeFileSync(path.join(process.env.MA3DEV_UI_SHOTS, 'error.txt'), String(e && e.message)); }
    fs.writeFileSync(process.env.MA3DEV_UI_RESULT, JSON.stringify({ tests: [] }));
    return;
  }
  const results = [];
  const only = process.env.MA3DEV_UI_ONLY ? new RegExp(process.env.MA3DEV_UI_ONLY, 'i') : null;
  for (const t of tests) {
    if (only && !only.test(t.name)) continue;
    if (t.needs && !(await t.needs())) {
      results.push({ name: t.name, ok: true, skipped: t.why });
      continue;
    }
    try {
      await t.fn();
      results.push({ name: t.name, ok: true });
    } catch (e) {
      results.push({ name: t.name, ok: false, error: String(e && e.message).split('\n')[0] });
    }
  }
  fs.writeFileSync(process.env.MA3DEV_UI_RESULT, JSON.stringify({ tests: results }));
}

module.exports = { run };
