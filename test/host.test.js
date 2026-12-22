'use strict';
// What a first-time user meets, on the real extension code with a stand-in for VS Code (test/fakeVscode.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { start } = require('./fakeVscode');
const { ask, haveLua } = require('./fakeConsole');
const bridge = require('../lib/bridge');
const pkg = require('../package.json');

const host = (name, options, fn) => test(name, async (t) => {
  const h = start(options);
  t.after(h.stop);
  await fn(h, t);
});
// Answers bridge requests with the shipped bridge code on desktop Lua.
function connect(h, t, target = 'ma3') {
  const seen = [];
  t.mock.method(bridge, 'status', () => ({ running: true, ageS: 0 }));
  t.mock.method(bridge, 'run', async (dir, code, timeout, wait) => (seen.push({ code, timeout, wait }), ask(code, { target })));
  return seen;
}

host('every command in package.json is registered', {}, async (h) => {
  for (const c of pkg.contributes.commands) assert.ok(h.commands[c.command], c.command);
});

host('the object browser lists the bundled tree when no console is connected', {}, async (h) => {
  for (const target of ['ma3', 'ma2']) {
    h.run('ma3.objects.switch', target);
    const rows = await h.trees['ma3.objects'].getChildren();
    assert.ok(rows.length > 3, target);
    assert.ok((await h.trees['ma3.objects'].getChildren(rows.find((r) => r.item.collapsibleState))).length, `${target} opens a branch`);
  }
});

host('new plugin: starter, name, and it runs', { answers: { '(1 of 2)': 'ask', '(2 of 2)': 'Hello' } }, async (h, t) => {
  await h.run('ma3.newPlugin');
  assert.match(fs.readFileSync(path.join(h.ws, 'Hello', 'Hello.lua'), 'utf8'), /MessageBox/);
  assert.deepStrictEqual(h.said(/ready to edit/).buttons, ['Run']);
  if (!haveLua) return;
  const seen = connect(h, t);
  await h.run('ma3.runOnConsole');
  assert.match(h.log.output.join('\n'), /Message box on the console: Hello\][\s\S]*Ran: ClearAll[\s\S]*Finished in/);
  assert.ok(seen[0].wait > 60, 'waits for someone to answer a pop-up');
});

host('new plugin with no folder open asks where to put it', { folder: false, answers: { '(1 of 2)': 'blank', '(2 of 2)': 'Hello' } }, async (h) => {
  await h.run('ma3.newPlugin');
  assert.ok(h.said(/Where should the Hello folder go/));
  assert.ok(fs.existsSync(path.join(h.ws, 'Hello', 'Hello.xml')));
});

host('run: an error lands on its line in the plugin file, in plain words', {}, async (h, t) => {
  if (!haveLua) return;
  await h.run('ma3.newPlugin', 'Bad');
  const file = path.join(h.ws, 'Bad', 'Bad.lua');
  await h.open(file, 'local function Main()\n  printf("x")\nend\nreturn Main\n');
  connect(h, t);
  await h.run('ma3.runOnConsole');
  const [d] = h.diagnostics[`ma3-run:${file}`];
  assert.equal(d.range.start.line, 1);
  assert.match(d.message, /capital letters/);
});

host('run with an argument remembers it, and passes it on', { answers: { 'with an argument': 'blue' } }, async (h, t) => {
  if (!haveLua) return;
  await h.open(path.join(h.ws, 'A', 'A.xml'), '<GMA3 DataVersion="2.0.0.0"><Plugin Name="A" Version="0.1.0"><ComponentLua Name="A" FileName="A.lua" /></Plugin></GMA3>');
  await h.open(path.join(h.ws, 'A', 'A.lua'), 'return function(_, colour) Printf("colour " .. colour) end');
  connect(h, t);
  await h.run('ma3.runPluginWithArgument');
  assert.match(h.log.output.join('\n'), /colour blue/);
});

host('run without a connection leads to Connect', { answers: { 'Run failed': 'Connect...' } }, async (h) => {
  await h.open(path.join(h.ws, 'a.lua'), 'return 1');
  await h.run('ma3.runOnConsole');
  assert.match(h.said(/Run failed/).msg, /isn't running on the console/);
  await new Promise((r) => setImmediate(r));
  assert.ok(h.log.ran.includes('ma3.connect'));
});

for (const [target, first] of [['ma3', 'Import Plugin Library "LuaBridge" At Plugin 99 /nc'], ['ma2', 'Import "LuaBridge_MA2" At Plugin 99 /o /nc']]) {
  host(`connect (${target}): files copied, two lines to paste, no OSC or Telnet`, {}, async (h, t) => {
    await h.run('ma3.installBridge', { target });
    const [page] = h.log.panels;
    assert.ok(fs.readdirSync(path.join(h.dir, target === 'ma2' ? 'ma2plugins' : 'library/plugins')).length === 2);
    await page.say({ cmd: 'ready' });
    assert.equal(page.posted.at(-1).commands[0], first);
    assert.equal(page.posted.at(-1).running, false);
    await page.say({ cmd: 'slot', slot: '12' });
    await page.say({ cmd: 'copy', which: 1 });
    assert.match(h.log.clipboard, /Plugin 12$/);
    await page.say({ cmd: 'slot', slot: '3 /o; Delete' });
    await page.say({ cmd: 'copy', which: 1 });
    assert.match(h.log.clipboard, /Plugin 12$/, 'anything but a number is ignored');
    t.mock.method(bridge, 'status', () => ({ running: true }));
    await page.say({ cmd: 'ready' });
    assert.equal(page.posted.at(-1).running, true);
  });
}

host('connect says so when onPC is not on this computer', { settings: { 'ma3.pluginsPath': path.join(path.parse(__dirname).root, 'no-such', 'a', 'b', 'c') } }, async (h) => {
  await h.run('ma3.installBridge', { target: 'ma3' });
  await h.log.panels[0].say({ cmd: 'ready' });
  assert.match(h.log.panels[0].posted.at(-1).problem, /was not found on this computer/);
});

host('a lone Lua file can be made a plugin', { answers: { 'not a plugin yet': 'Create It' } }, async (h) => {
  const file = path.join(h.ws, 'old', 'My & tool.lua');
  await h.open(file, 'local function Main() Printf("x") end\nreturn Main');
  await h.run('ma3.deploy');
  await new Promise((r) => setTimeout(r, 20));
  assert.match(fs.readFileSync(path.join(h.ws, 'old', 'My & tool.xml'), 'utf8'), /Name="My &amp; tool"/);
  await h.run('ma3.createManifest', file);
  assert.ok(h.said(/already exists/), 'never overwrites');
});

host('send to console asks for the slot once per plugin', { answers: { 'Plugin pool number': '7' } }, async (h, t) => {
  if (!haveLua) return;
  await h.run('ma3.newPlugin', 'Send');
  const seen = connect(h, t);
  await h.run('ma3.deployAndRun');
  await h.run('ma3.deployAndRun');
  assert.equal(h.log.popups.filter((p) => p.kind === 'input').length, 1);
  assert.match(seen.at(-1).code, /At Plugin 7 \/nc/);
});

host('the import command fits the console', {}, async (h) => {
  await h.run('ma3.newPluginMa2', 'Two');
  await h.run('ma3.copyImportCommand', 4);
  assert.equal(h.log.clipboard, 'Import "Two" At Plugin 4 /o /nc');
});

host('release: lists what to look at, sets one version, zips with the README', { answers: { 'before releasing': 'Release Anyway', 'Version for this release': 'minor', 'How should the Lua': 'Readable' } }, async (h) => {
  await h.run('ma3.newPlugin', 'Rel');
  const dir = path.join(h.ws, 'Rel');
  await h.open(path.join(dir, 'Rel.lua'), 'local VERSION = "0.1.0"\n-- TODO tidy\nreturn function() Printf(VERSION) end\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'Hi');
  const out = await h.run('ma3.packagePlugin');
  assert.equal(path.basename(out), 'Rel-0.2.0.zip');
  assert.match(h.said(/before releasing/).detail, /Rel\.lua:2: a TODO note/);
  assert.match(fs.readFileSync(path.join(dir, 'Rel.xml'), 'utf8'), /Version="0\.2\.0"/);
  assert.match(fs.readFileSync(path.join(dir, 'Rel.lua'), 'utf8'), /VERSION = "0\.2\.0"/);
  const bytes = fs.readFileSync(out).toString('latin1');
  for (const n of ['Rel.xml', 'Rel.lua', 'README.md']) assert.ok(bytes.includes(`Rel-0.2.0/${n}`), n);
});

host('release: saying no, or versions that disagree, changes nothing', {}, async (h) => {
  await h.run('ma3.newPlugin', 'Rel');
  const dir = path.join(h.ws, 'Rel');
  assert.equal(await h.run('ma3.packagePlugin'), null);
  await h.open(path.join(dir, 'Rel.lua'), 'local VERSION = "9.0.0"\nreturn function() end\n');
  await h.run('ma3.packagePlugin', { part: 'patch', yes: true });
  assert.match(h.said(/Not released/).msg, /manifest says 0\.1\.0, Rel\.lua says 9\.0\.0/);
  assert.ok(!fs.existsSync(path.join(dir, 'dist')));
  assert.match(fs.readFileSync(path.join(dir, 'Rel.xml'), 'utf8'), /Version="0\.1\.0"/);
});

host('release: a protected plugin still runs', {}, async (h, t) => {
  if (!haveLua) return;
  await h.run('ma3.newPlugin', 'Pro');
  connect(h, t);
  const out = await h.run('ma3.packagePlugin', { part: 'patch', protect: true, yes: true });
  assert.ok(out, JSON.stringify(h.log.popups));
  assert.match(fs.readFileSync(path.join(h.ws, 'Pro', 'Pro.lua'), 'utf8'), /Printf\("Pro started"\)/, 'the source stays readable');
});

host('Start Here: every row runs a real command and the beer link opens', {}, async (h) => {
  const view = h.trees['ma3.start'];
  const rows = view.getChildren().flatMap((r) => (r.children ? r.children : [r]));
  assert.ok(rows.length <= 16);
  for (const r of rows) assert.ok(h.commands[view.getTreeItem(r).command.command], r.label);
  await h.run('ma3.beer');
  assert.equal(h.log.opened, pkg.sponsor.url);
});
