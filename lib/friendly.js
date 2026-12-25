'use strict';

// Console results in plain words: where an error is, what Lua's message means, and what to try.

// [pattern, explanation]; the first match wins. Explanations say what happened, then what to check.
const EXPLAIN = [
  [/attempt to call a nil value \((?:global|field|method|local|upvalue) '([^']+)'\)/, (m) => `There is no function called "${m[1]}" here. Check the spelling and the capital letters: Lua treats printf and Printf as different names.`],
  [/attempt to index a nil value \((?:global|local|upvalue|field) '([^']+)'\)/, (m) => `"${m[1]}" is empty (nil), so nothing can be read from it. Check that it was set, and that the console object it should hold exists in this show.`],
  [/attempt to index a nil value/, () => 'Something before the last dot or colon is empty (nil). Check that the console object you are asking for exists in this show.'],
  [/attempt to call a nil value/, () => 'The thing being called is not a function. Check its spelling and capital letters.'],
  [/attempt to perform arithmetic on a nil value(?: \(\w+ '([^']+)'\))?/, (m) => `${m[1] ? `"${m[1]}"` : 'A value'} is empty (nil), so it cannot be used in a calculation.`],
  [/attempt to concatenate a (\w+) value(?: \(\w+ '([^']+)'\))?/, (m) => `${m[2] ? `"${m[2]}"` : 'A value'} is ${m[1] === 'nil' ? 'empty (nil)' : `a ${m[1]}`}, so it cannot be joined to text with "..". Wrap it in tostring().`],
  [/attempt to compare (\w+) with (\w+)|attempt to compare two (\w+) values/, () => 'The two values are of different kinds (or empty). Console variables and typed input are often text: convert them with tonumber() first.'],
  [/'end' expected/, () => 'A function, if, for or while block is not closed. Add the missing "end".'],
  [/unexpected symbol near/, () => 'Lua cannot read the code at this point. Look for a missing comma, bracket or quote on this line or the one above.'],
  [/unfinished string/, () => 'A piece of text is missing its closing quote.'],
  [/(?:'[^']+'|<eof>) expected/, () => 'Something is missing here, often a closing bracket, "then" or "do".'],
];

function explain(message) {
  for (const [re, say] of EXPLAIN) {
    const m = re.exec(message);
    if (m) return say(m);
  }
  return '';
}

// "Name.lua:12: text", "bridge:3: text" -> {file, line (1-based), message}. The bridge names a plain run "bridge".
function locate(error) {
  const text = String(error || '');
  const first = text.split('\n')[0];
  const m = /^(?:\.\.\.)?(.*?\.lua|bridge):(\d+): ?(.*)$/.exec(first);
  if (m) return { file: m[1] === 'bridge' ? '' : m[1], line: Number(m[2]), message: m[3] };
  return { file: '', line: 0, message: first };
}

// The output panel text for one run. offset: lines above the code that was sent (a selection), so that the line
// number shown is the one in the editor.
function formatRun(r, { offset = 0 } = {}) {
  const lines = (r.output || []).map((l) => `  ${l}`);
  if (r.ok) {
    const returns = r.returns || [];
    lines.push(`Finished in ${r.cpu_ms} ms.${returns.length ? ` Returned: ${returns.join(', ')}` : ''}`);
    if (returns.length && returns.every((v) => /^function: /.test(v))) {
      lines.push('Only the file was loaded: it returned its functions, and none of them was started. To start a plugin, its folder needs an .xml manifest (grandMA: Create Manifest for This Lua File).');
    }
    return lines.join('\n');
  }
  const at = locate(r.error);
  const line = at.line ? at.line + (at.file ? 0 : offset) : 0;
  lines.push(`Error${line ? ` on line ${line}` : ''}${at.file ? ` of ${at.file}` : ''}: ${at.message}`);
  const why = explain(at.message);
  if (why) lines.push(`  ${why}`);
  const trace = String(r.error).split('\n').slice(1).filter((l) => /\.lua:\d+:|bridge:\d+:/.test(l));
  if (trace.length > 1) lines.push('  Called from:', ...trace.slice(1).map((l) => `    ${l.trim()}`));
  return lines.join('\n');
}

module.exports = { explain, locate, formatRun };
