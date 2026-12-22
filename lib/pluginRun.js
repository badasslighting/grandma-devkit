'use strict';

// "Run" for a plugin: loading a plugin file only defines its functions, so nothing visible happens until the
// function it returns (its main function) is called. This builds Lua for the bridge that loads every component the
// way the console does, calls the first component's main function with an optional argument, and leaves pop-ups to
// the console while noting them in the output.

const LIMIT_S = 10; // running time without yielding or waiting on a pop-up
const TOTAL_S = 120; // then a plugin that keeps yielding is stopped, so that it does not hold the bridge

function longString(text) {
  let eq = '';
  while (text.includes(`]${eq}]`) || text.endsWith(`]${eq}`)) eq += '=';
  return `[${eq}[\n${text}]${eq}]`; // Lua drops a newline right after the opening bracket
}
const quote = (s) => `"${String(s).replace(/[\\"\n\r\0]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\0': '\\0' })[c])}"`;

// components: [{name, file, text}], in manifest order. arg: the text after the plugin on the command line, or ''.
function buildPluginRunLua({ name, target, components, arg = '' }) {
  if (!components.length) throw new Error('This plugin has no Lua file.');
  const list = components.map((c) => `{ name = ${quote(c.name || name)}, file = ${quote(c.file)}, src = ${longString(c.text)} }`);
  return String.raw`local parts = { ${list.join(',\n')} }
local pluginName, arg, ma2 = ${quote(name)}, ${arg === '' ? 'nil' : quote(arg)}, ${target === 'ma2'}
local host = _ENV
local clock, started, paused = os.clock, os.clock(), 0
local segment = clock()
-- Time spent waiting (pop-ups, yields) does not count as running time.
local function waiting(fn)
  return function(...)
    local t = clock()
    local r = table.pack(pcall(fn, ...))
    paused = paused + clock() - t
    segment = clock()
    if not r[1] then error(r[2], 0) end
    if clock() - started > ${TOTAL_S} then error('Stopped: still running after ${TOTAL_S} seconds. Use Send to Console for a plugin that keeps running.', 0) end
    return table.unpack(r, 2, r.n)
  end
end
local say = ma2 and host.gma.feedback or host.Printf
local function popup(label, fn)
  if not fn then return nil end
  local w = waiting(fn)
  return function(a, ...)
    local title = type(a) == 'table' and a.title or a
    host.print('[' .. label .. ' on the console: ' .. tostring(title or '') .. ']')
    return w(a, ...)
  end
end
local env = setmetatable({}, { __index = host })
env._G = env
if ma2 then
  local gui = setmetatable({ confirm = popup('Question', host.gma.gui and host.gma.gui.confirm), msgbox = popup('Message', host.gma.gui and host.gma.gui.msgbox) }, { __index = host.gma.gui })
  env.gma = setmetatable({ gui = gui, textinput = popup('Text input', host.gma.textinput), sleep = host.gma.sleep and waiting(host.gma.sleep) }, { __index = host.gma })
else
  env.MessageBox = popup('Message box', host.MessageBox)
  env.TextInput = popup('Text input', host.TextInput)
  env.Confirm = popup('Question', host.Confirm)
  env.PopupInput = popup('List', host.PopupInput)
  env.coroutine = setmetatable({ yield = waiting(host.coroutine.yield) }, { __index = host.coroutine })
end
if debug and debug.sethook then
  debug.sethook(function()
    if clock() - segment > ${LIMIT_S} then
      error('Stopped: ran for ${LIMIT_S} seconds without giving the console a turn. Add ' .. (ma2 and 'gma.sleep(0.1)' or 'coroutine.yield(0.1)') .. ' to long loops.', 2)
    end
  end, '', 100000)
end
local signal, main, handles, display = {}, nil, {}, nil
if not ma2 then
  -- The plugin's own pool object, when it has been imported: plugins read it as their fourth argument.
  pcall(function()
    for _, p in ipairs(host.DataPool().Plugins:Children()) do
      if p.name == pluginName then for i, c in ipairs(p:Children()) do handles[i] = c end break end
    end
  end)
  pcall(function() display = host.GetDisplayByIndex(1) end)
end
for i, p in ipairs(parts) do
  local chunk, err = load(p.src, '@' .. p.file, 't', env)
  if not chunk then error(err, 0) end
  local fn = chunk(pluginName, p.name, signal, handles[i])
  if i == 1 then main = fn end
end
if type(main) ~= 'function' then
  host.print('[' .. parts[1].file .. ' returned no main function, so only the file itself ran. End it with: return Main]')
  return
end
if ma2 then return main(arg) end
return main(display, arg)
`;
}

module.exports = { buildPluginRunLua, longString, TOTAL_S };
