'use strict';
// A stand-in for the console side: runs the shipped LuaBridge code on desktop Lua with stub console functions,
// so generated Lua goes through the same loader, guard and reply format as on onPC.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const haveLua = (() => { try { execFileSync('lua', ['-v'], { stdio: 'pipe' }); return true; } catch (_) { return false; } })();

const STUBS = {
  ma3: `Enums = { PathType = {} }
function Printf(f, ...) end ErrPrintf, Echo, ErrEcho = Printf, Printf, Printf
function print() end
CMDS = {}
function Cmd(c) CMDS[#CMDS + 1] = c end
function MessageBox(t) return { success = true, result = 1 } end
function GetDisplayByIndex(i) return 'display' .. i end
function SelectionCount() return 2 end
function SelectionFirst() return 0 end
function SelectionNext(i) if i == 0 then return 1 end end
function GetSubfixture(i) return { name = 'Fixture ' .. i } end
local comp = { name = 'part' }
local plug = { name = 'Demo', Children = function() return { comp } end }
function DataPool() return { Plugins = { Children = function() return { plug } end } } end`,
  ma2: `function print() end
gma = { echo = function() end, feedback = function() end, cmd = function(c) end, sleep = function() end, textinput = function() return '7' end, gui = { confirm = function() return true end, msgbox = function() end } }`,
};

// -> the bridge's reply, as bridge.run would give it
function ask(code, { target = 'ma3', timeout = 0, before = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devkit-console-'));
  try {
    fs.writeFileSync(path.join(dir, 'request'), `id=1 timeout=${timeout} op=run\n${code}`);
    const bridge = path.join(__dirname, '..', 'bridge', target === 'ma2' ? 'LuaBridge_MA2.lua' : 'LuaBridge.lua');
    fs.writeFileSync(path.join(dir, 'driver.lua'), `${STUBS[target]}\n${before}\nlocal out = io.stdout
if not GetPath then function GetPath() return '/tmp' end end
local b = assert(loadfile(arg[1]))('__test__') b.setEnv()
local f = assert(io.open(arg[2], 'rb')) local raw = f:read('a') f:close()
out:write((b.handle(raw)))`);
    return JSON.parse(execFileSync('lua', [path.join(dir, 'driver.lua'), bridge, path.join(dir, 'request')], { encoding: 'utf8' }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { ask, haveLua };
