'use strict';

// Starter plugins offered by New Plugin: small, complete and commented, so there is something to change on day one.

const MA3_HEAD = (name) => `-- ${name}
--
-- The console loads this file, then calls the function returned on the last line (Main).
-- To try it from VS Code: "grandMA: Run on Console".
`;
const MA2_HEAD = MA3_HEAD;

const STARTERS = {
  ma3: [
    {
      id: 'blank',
      label: 'Blank plugin',
      detail: 'Prints one line. The smallest plugin that works.',
      lua: (name) => `${MA3_HEAD(name)}
-- argument is the text typed after the plugin on the command line: Plugin 1 "hello"
local function Main(displayHandle, argument)
    Printf("${name} started")
end

return Main
`,
    },
    {
      id: 'ask',
      label: 'Ask a question, then run a command',
      detail: 'Shows a pop-up with two buttons and runs a console command if you confirm.',
      lua: (name) => `${MA3_HEAD(name)}
-- Change this to the command you want to run.
local COMMAND = "ClearAll"

local function Main()
    local answer = MessageBox({
        title = "${name}",
        message = "Run this command?\\n" .. COMMAND,
        commands = {
            { value = 0, name = "Cancel" },
            { value = 1, name = "Run it" },
        },
    })

    if answer.success and answer.result == 1 then
        Cmd(COMMAND)
        Printf("Ran: %s", COMMAND)
    else
        Printf("Cancelled")
    end
end

return Main
`,
    },
    {
      id: 'selection',
      label: 'Go through the selected fixtures',
      detail: 'Lists every fixture you have selected. A base for tools that work on a selection.',
      lua: (name) => `${MA3_HEAD(name)}
local function Main()
    if SelectionCount() == 0 then
        Printf("Select some fixtures first")
        return
    end

    -- SelectionFirst gives the first selected fixture, SelectionNext the one after it, then nil.
    local index = SelectionFirst()
    while index do
        local fixture = GetSubfixture(index)
        Printf("Selected: %s", tostring(fixture.name))
        index = SelectionNext(index)
    end
end

return Main
`,
    },
  ],
  ma2: [
    {
      id: 'blank',
      label: 'Blank plugin',
      detail: 'Prints one line. The smallest plugin that works.',
      lua: (name) => `${MA2_HEAD(name)}
-- argument is the text typed after the plugin on the command line: Plugin 1 "hello"
local function main(argument)
    gma.feedback("${name} started")
end

return main
`,
    },
    {
      id: 'ask',
      label: 'Ask a question, then run a command',
      detail: 'Shows an Ok / Cancel pop-up and runs a console command if you confirm.',
      lua: (name) => `${MA2_HEAD(name)}
-- Change this to the command you want to run.
local COMMAND = "ClearAll"

local function main()
    -- confirm gives true for Ok and nil for Cancel
    if gma.gui.confirm("${name}", "Run this command? " .. COMMAND) then
        gma.cmd(COMMAND)
        gma.feedback("Ran: " .. COMMAND)
    else
        gma.feedback("Cancelled")
    end
end

return main
`,
    },
    {
      id: 'input',
      label: 'Ask for a number',
      detail: 'Asks for a number, checks it and uses it in a command.',
      lua: (name) => `${MA2_HEAD(name)}
local function main()
    -- Typed input is always text; tonumber gives nil when it is not a number.
    local group = tonumber(gma.textinput("Which group?", "1"))
    if not group then
        gma.feedback("Cancelled, or not a number")
        return
    end
    gma.cmd("Group " .. string.format("%d", group))
end

return main
`,
    },
  ],
};

const starter = (target, id) => STARTERS[target === 'ma2' ? 'ma2' : 'ma3'].find((s) => s.id === id) || STARTERS[target === 'ma2' ? 'ma2' : 'ma3'][0];

module.exports = { STARTERS, starter };
