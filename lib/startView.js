'use strict';

// The "Start Here" view: the everyday actions in the order they are used, in plain words. Everything else stays in
// the Command Palette. Pure data, so that the tests can check it without VS Code.

const BEER_URL = 'https://buymeacoffee.com/badasslightingtools';

// state: {target: 'ma2'|'ma3', running, plugin: name of the open plugin or '', lua: a Lua file is open}
function startItems({ target, running, plugin, lua }) {
  const ma2 = target === 'ma2';
  const name = ma2 ? 'grandMA2' : 'grandMA3';
  const row = (label, command, icon, tooltip, description = '') => ({ label, command, icon, tooltip, description });
  return [
    row(running ? `Connected to ${name}` : `Not connected to ${name}`, 'ma3.connect', running ? 'pass-filled' : 'debug-disconnect', running ? 'The LuaBridge is running. Click for actions.' : 'You can write code without a console. Click to connect when you want to run it.', running ? '' : 'click to connect'),
    {
      label: 'Write',
      children: [
        row('New grandMA3 plugin', 'ma3.newPlugin', 'new-file', 'Creates a folder with a working starter plugin'),
        row('New grandMA2 plugin', 'ma3.newPluginMa2', 'new-file', 'Creates a folder with a working starter plugin'),
        ...(lua && !plugin ? [row('Make this Lua file a plugin', 'ma3.createManifest', 'file-code', 'Writes the .xml file the console needs to import it')] : []),
        ...(ma2 ? [] : [row('Design a pop-up', 'ma3.dialogDesigner.open', 'comment-discussion', 'Build a message box with buttons and get the Lua'), row('Find a console object', 'ma3.objects.search', 'search', 'Search every kind of console object by name')]),
      ],
    },
    {
      label: 'Try it on the console',
      children: [
        row('Run', 'ma3.runOnConsole', 'play', 'Runs the open plugin, or only the lines you selected', plugin),
        row('Run with an argument', 'ma3.runPluginWithArgument', 'run-all', 'Runs the plugin as if you typed text after it on the command line'),
        row('Send to console', 'ma3.deployAndRun', 'cloud-upload', 'Puts the plugin in the plugin pool and starts it there'),
        row('Try single lines of Lua', 'ma3.repl.open', 'terminal', 'Type Lua and see the result at once'),
      ],
    },
    {
      label: 'Share it',
      children: [
        row('Copy to a USB stick', 'ma3.exportToUsb', 'save-all', 'Puts the files where a real console looks for them'),
        row('Release (check, version, zip)', 'ma3.packagePlugin', 'package', 'Checks the plugin, sets one version everywhere and makes a zip'),
      ],
    },
    {
      label: 'Help',
      children: [
        row('Get started, step by step', 'ma3.getStarted', 'book', 'A short walkthrough'),
        row('Buy me a beer', 'ma3.beer', 'heart', BEER_URL),
      ],
    },
  ];
}

module.exports = { startItems, BEER_URL };
