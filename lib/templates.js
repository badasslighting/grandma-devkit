'use strict';

const { starter } = require('./starters');

const luaTemplate = (name, id = 'blank') => starter('ma3', id).lua(name);
const ma2LuaTemplate = (name, id = 'blank') => starter('ma2', id).lua(name);

function xmlTemplate(name, dataVersion = '2.0.0.0') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<GMA3 DataVersion="${dataVersion}">
\t<Plugin Name="${name}" Version="0.1.0">
\t\t<ComponentLua Name="${name}" FileName="${name}.lua" />
\t</Plugin>
</GMA3>
`;
}

// version is the grandMA2 software version, e.g. "3.9.61" -> major 3, minor 9, stream 61.
function ma2XmlTemplate(name, version = '3.9.61') {
  const [major, minor, stream] = String(version).split('.');
  return `<?xml version="1.0" encoding="utf-8"?>
<MA xmlns="http://schemas.malighting.de/grandma2/xml/MA" major_vers="${major || 3}" minor_vers="${minor || 9}" stream_vers="${stream || 61}">
\t<Plugin index="0" execute_on_load="0" name="${name}" luafile="${name}.lua" />
</MA>
`;
}

// Plugin names become file names and console identifiers; keep them to letters, digits, _ and -.
function validName(name) {
  return /^[A-Za-z][\w-]*$/.test(name || '');
}

// Text for an XML attribute (a file name may hold & or a quote).
const xmlText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

module.exports = { xmlText, luaTemplate, xmlTemplate, ma2LuaTemplate, ma2XmlTemplate, validName };
