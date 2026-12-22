'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ask, haveLua } = require('./fakeConsole');
const { buildPluginRunLua, longString } = require('../lib/pluginRun');
const { formatRun, locate, explain } = require('../lib/friendly');
const { STARTERS } = require('../lib/starters');
const { splitSettings, compileLua, wrapCompiled } = require('../lib/protect');
const { unquote } = require('../lib/objectTree');
const { lintRules } = require('../lib/rules');
const { findBlockingLoops } = require('../lib/lint');
const { buildIndex } = require('../lib/apiModel');

const lua = { skip: !haveLua && 'no lua on the PATH' };
const plugin = (text, more = {}) => buildPluginRunLua({ name: 'Demo', target: 'ma3', components: [{ name: 'Demo', file: 'Demo.lua', text }], ...more });

test('long strings hold any Lua text', () => {
  assert.ok(longString('a ]] b ]=] c').startsWith('[==['));
  assert.ok(longString('ends with ]').startsWith('[=['));
});

test('real Lua: running a plugin starts its main function, with display and argument', lua, () => {
  const r = ask(plugin('local function Main(display, argument)\n  Printf("hello %s %s", display, argument)\nend\nreturn Main', { arg: 'say "hi" \\ there' }));
  assert.deepStrictEqual([r.ok, r.output], [true, ['hello display1 say "hi" \\ there']]);
});

test('real Lua: the chunk gets the plugin name, component name, shared table and its own pool object', lua, () => {
  const code = buildPluginRunLua({
    name: 'Demo', target: 'ma3', arg: '',
    components: [
      { name: 'One', file: 'One.lua', text: 'local p, c, s, h = ...\nreturn function(_, a) Printf("%s %s %s %s %s", p, c, s.two, h.name, tostring(a)) end' },
      { name: 'Two', file: 'Two.lua', text: 'select(3, ...).two = "shared"' },
    ],
  });
  assert.deepStrictEqual(ask(code).output, ['Demo One shared part nil']);
});

test('real Lua: grandMA2 gives the argument first', lua, () => {
  const code = buildPluginRunLua({ name: 'Demo', target: 'ma2', arg: 'x', components: [{ name: 'Demo', file: 'Demo.lua', text: 'return function(a) gma.feedback(a) gma.gui.confirm("Sure?", "") end' }] });
  assert.deepStrictEqual(ask(code, { target: 'ma2' }).output, ['x', '[Question on the console: Sure?]']);
});

test('real Lua: errors name the plugin file and line; a file without a main function says so', lua, () => {
  const r = ask(plugin('local function Main()\n  local t\n  return t.x\nend\nreturn Main'));
  assert.deepStrictEqual([locate(r.error).file, locate(r.error).line], ['Demo.lua', 3]);
  assert.match(formatRun(r), /Error on line 3 of Demo\.lua: attempt to index a nil value[\s\S]*"t" is empty/);
  const bad = ask(plugin('local function Main()\nreturn Main'));
  assert.equal(locate(bad.error).file, 'Demo.lua');
  assert.match(formatRun(bad), /Add the missing "end"/);
  assert.match(ask(plugin('local x = 1')).output[0], /returned no main function/);
});

test('real Lua: a loop that never yields is stopped; time spent on a pop-up does not count', lua, () => {
  const fast = plugin('return function() while true do end end').replace(/> 10 then/, '> 0.2 then');
  assert.match(ask(fast).error, /without giving the console a turn/);
  const popup = plugin('return function() local r = MessageBox({ title = "T" }) for i = 1, 1e6 do end return r.result end').replace(/> 10 then/, '> 0.4 then');
  const r = ask(popup, { before: `function MessageBox() os.execute('node -e "setTimeout(()=>{},700)"') return { result = 5 } end` });
  assert.deepStrictEqual([r.ok, r.returns], [true, ['5']], r.error);
});

test('real Lua: plugin globals stay out of the next run', lua, () => {
  assert.equal(ask(`${'do '}${plugin('LEAK = 1\nreturn function() end').replace(/return main\(display, arg\)\n$/, 'main(display, arg)\n')} end\nreturn tostring(LEAK)`).returns[0], '"nil"');
});

test('plain words for the usual mistakes', () => {
  assert.match(explain("attempt to call a nil value (global 'printf')"), /capital letters/);
  assert.match(explain('attempt to compare number with string'), /tonumber/);
  assert.equal(explain('something new'), '');
  assert.match(formatRun({ ok: false, error: 'bridge:2: boom', cpu_ms: 1 }, { offset: 4 }), /^Error on line 6: boom$/);
  assert.equal(formatRun({ ok: true, returns: ['42'], output: ['hi'], cpu_ms: 3 }), '  hi\nFinished in 3 ms. Returned: 42');
  assert.match(formatRun({ ok: true, returns: ['function: 0x1', 'function: 0x2'], cpu_ms: 0 }), /none of them was started/);
});

test('starters: every one runs, passes the checks and ends with its main function', () => {
  const api = buildIndex(require('../data/api.json')).api;
  for (const target of ['ma3', 'ma2']) {
    for (const s of STARTERS[target]) {
      const text = s.lua('Demo');
      assert.deepStrictEqual([...findBlockingLoops(text), ...lintRules(text, api, { target })], [], `${target} ${s.id}`);
      if (!haveLua) continue;
      const r = ask(buildPluginRunLua({ name: 'Demo', target, components: [{ name: 'Demo', file: 'Demo.lua', text }] }), { target });
      assert.ok(r.ok, `${target} ${s.id}: ${r.error}`);
      assert.ok(r.output.length, `${target} ${s.id} shows something`);
    }
  }
});

test('real Lua: a protected file loads and runs, keeps its settings readable and carries the version', lua, () => {
  const src = 'select(3, ...).Settings = { size = 3 }\n-- ==== END OF SETTINGS ====\nlocal _, _, shared = ...\nreturn function() Printf("size %d", shared.Settings.size) end\n';
  const { header, code } = splitSettings(src);
  const r = ask(compileLua('Demo.lua', code));
  assert.ok(r.ok, r.error);
  const text = wrapCompiled({ name: 'Demo', version: '1.2.0', file: 'Demo.lua', header, hex: unquote(r.returns[0]) });
  assert.match(text, /^-- Demo 1\.2\.0\nselect\(3, \.\.\.\)\.Settings/);
  assert.doesNotMatch(text, /size %d/);
  assert.deepStrictEqual(ask(plugin(text)).output, ['size 3']);
  assert.throws(() => splitSettings('local SIZE = 3\n-- END OF SETTINGS\nreturn SIZE'), /cannot see it/);
});
