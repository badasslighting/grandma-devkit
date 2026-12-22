'use strict';
const { longString } = require('./pluginRun');

// Protected builds (grandMA3): the console compiles the Lua, because compiled Lua only loads in the Lua version that
// made it. The file stays a normal .lua file that loads the compiled code. Lines above "-- END OF SETTINGS" stay
// readable, for settings the user of the plugin may change.

const MARKER = /^--[ =-]*END OF SETTINGS\b.*$/m;

function splitSettings(text) {
  const t = text.replace(/\r\n/g, '\n');
  const m = MARKER.exec(t);
  if (!m) return { header: '', code: t };
  const cut = m.index + m[0].length + 1;
  const header = t.slice(0, cut);
  // The compiled part is a chunk of its own, so a local of the settings part would not exist there.
  const local = /^local\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/m.exec(header);
  if (local) throw new Error(`"local ${local[1]}" is above END OF SETTINGS, and the protected code below cannot see it. Put the settings in the table every part of a plugin shares: select(3, ...).Settings = { ... }`);
  return { header, code: t.slice(cut) };
}

// Lua for the bridge: compiles the code, checks that the result loads, and returns it as hexadecimal text.
const compileLua = (file, code) => `local fn = assert(load(${longString(code)}, ${JSON.stringify(`=${file}`)}, 't'))
local dump = string.dump(fn, true)
assert(load(dump, 'check', 'b'))
return (dump:gsub('.', function(c) return string.format('%02x', c:byte()) end))`;

function wrapCompiled({ name, version, file, header, hex }) {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error('The console returned no compiled code.');
  const bytes = hex.match(/../g).map((h) => `\\${String(parseInt(h, 16)).padStart(3, '0')}`);
  const out = [`-- ${name} ${version}`];
  if (header) out.push(header.replace(/\n$/, ''));
  out.push('-- Compiled for grandMA3.', 'local _b = {}');
  for (let i = 0; i < bytes.length; i += 60) out.push(`_b[${i / 60 + 1}] = "${bytes.slice(i, i + 60).join('')}"`);
  out.push(`return assert(load(table.concat(_b), ${JSON.stringify(`=${file}`)}, "b", _ENV))(...)`);
  return `${out.join('\n')}\n`;
}

module.exports = { splitSettings, compileLua, wrapCompiled };
