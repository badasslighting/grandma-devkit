'use strict';
const { reloadCommands } = require('./deploy');

// The "Connect to the console" page: three steps and a live status. It needs neither OSC nor Telnet, only two lines
// pasted into the console's command line. (Installing over OSC needs OSC on, and switching OSC on from VS Code needs
// the LuaBridge, so on grandMA3 the automatic way cannot be the first one offered.)
//   page -> extension: {cmd: 'copy', which} | {cmd: 'slot', slot} | {cmd: 'auto'} | {cmd: 'run'} | {cmd: 'folder'}
//   extension -> page: {type: 'state', running, copied, dest, problem, commands}

const consoleName = (t) => (t === 'ma2' ? 'grandMA2' : 'grandMA3');

// The two lines to paste: import the LuaBridge into a pool slot, then start it.
function bridgeCommands(target, slot) {
  if (!/^[1-9]\d*$/.test(String(slot))) throw new Error('The pool number must be a whole number above 0.');
  return reloadCommands(target, target === 'ma2' ? 'LuaBridge_MA2' : 'LuaBridge', slot);
}

function connectHtml(nonce, target, slot) {
  const name = consoleName(target);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>Connect to ${name}</title>
<style nonce="${nonce}">
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); max-width: 680px; margin: 0 auto; padding: 20px; line-height: 1.5; }
h1 { font-size: 1.5em; font-weight: 600; margin: 0 0 4px; }
h2 { font-size: 1.1em; margin: 22px 0 4px; }
p { margin: 4px 0 8px; }
.muted { color: var(--vscode-descriptionForeground); }
#status { margin: 16px 0; padding: 10px 12px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
#status.up { border-color: var(--vscode-testing-iconPassed, #73c991); }
#status.bad { border-color: var(--vscode-editorWarning-foreground, #cca700); }
.line { display: flex; gap: 8px; align-items: center; margin: 6px 0; flex-wrap: wrap; }
code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 5px 8px; flex: 1; min-width: 220px; overflow-wrap: anywhere; user-select: all; }
button { font: inherit; background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: 0; padding: 5px 12px; cursor: pointer; }
button.go { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
button:focus-visible, input:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
input { font: inherit; width: 70px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); padding: 4px 6px; }
[hidden] { display: none !important; }
</style></head><body>
<h1>Connect to ${name}</h1>
<p class="muted">You only need this to run code from VS Code. It works with ${name} onPC on this computer. For a real console, use Export Plugin to USB Stick instead.</p>
<div id="status" role="status" aria-live="polite">Checking...</div>
<div id="steps">
<h2>1. Open ${name} onPC</h2>
<p>Use an empty or test show: code you run can change it.</p>
<h2>2. Import the helper plugin</h2>
<p>Its name is LuaBridge, and its files are already copied. Paste this into the console's command line and press Enter.</p>
<div class="line"><label for="slot">Plugin pool number (pick an empty one)</label><input id="slot" type="number" min="1" value="${Number(slot) || 99}"></div>
<div class="line"><code id="c0"></code><button class="go" id="b0">Copy</button></div>
<h2>3. Start it</h2>
<p>Paste this the same way. This page changes to Connected within a few seconds.</p>
<div class="line"><code id="c1"></code><button class="go" id="b1">Copy</button></div>
<p class="muted">Loading a show stops the LuaBridge. Repeat step 3 to start it again.</p>
<p class="muted">${target === 'ma2' ? 'Telnet already on (the remote command line)?' : 'OSC command input already on?'} <button id="auto">Do steps 2 and 3 for me</button></p>
</div>
<div id="done" hidden><div class="line"><button class="go" id="run">Run the open file</button></div></div>
<script nonce="${nonce}">
const vs = acquireVsCodeApi(), $ = (id) => document.getElementById(id);
for (const i of [0, 1]) $('b' + i).onclick = () => { vs.postMessage({ cmd: 'copy', which: i }); $('b' + i).textContent = 'Copied'; setTimeout(() => ($('b' + i).textContent = 'Copy'), 1500); };
$('auto').onclick = () => vs.postMessage({ cmd: 'auto' });
$('run').onclick = () => vs.postMessage({ cmd: 'run' });
$('slot').oninput = () => vs.postMessage({ cmd: 'slot', slot: $('slot').value });
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type !== 'state') return;
  const s = $('status');
  s.className = m.running ? 'up' : m.problem ? 'bad' : '';
  s.textContent = m.running ? 'Connected. The LuaBridge is running.' : m.problem || 'Not connected yet. Waiting for the LuaBridge to start...';
  $('steps').hidden = m.running;
  $('done').hidden = !m.running;
  m.commands.forEach((c, i) => ($('c' + i).textContent = c));
});
vs.postMessage({ cmd: 'ready' });
</script></body></html>`;
}

module.exports = { bridgeCommands, connectHtml, consoleName };
