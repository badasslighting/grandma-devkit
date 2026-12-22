'use strict';
const zlib = require('zlib');

// Version bump for a plugin manifest and a zip of the files it names, for sharing a plugin.

const PARTS = ['major', 'minor', 'patch'];

// Bumps Version on every <Plugin> that has one. Returns {xml, from, to} for the first plugin.
function bumpVersion(xml, part) {
  const at = PARTS.indexOf(part);
  if (at === -1) throw new Error(`Bump major, minor or patch (got "${part}").`);
  let first = null;
  const out = xml.replace(/(<Plugin\b[^>]*?\bVersion=")([^"]*)(")/g, (all, pre, ver, post) => {
    const nums = ver.split('.').map(Number);
    if (nums.length < 2 || nums.some((n) => !Number.isInteger(n) || n < 0)) throw new Error(`Cannot bump version "${ver}"; use numbers like 0.1.0.`);
    while (nums.length < 3) nums.push(0);
    nums[at] += 1;
    for (let i = at + 1; i < 3; i++) nums[i] = 0;
    const next = nums.join('.');
    if (!first) first = { from: ver, to: next };
    return pre + next + post;
  });
  if (!first) throw new Error('No <Plugin Version="..."> found to bump.');
  return { xml: out, ...first };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// files: [{name, data: Buffer}] -> zip file as a Buffer (deflate, UTF-8 names, fixed timestamp).
function zip(files) {
  const DOS_TIME = 0;
  const DOS_DATE = (46 << 9) | (1 << 5) | 1; // 2026-01-01; fixed so identical input gives identical output
  const locals = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const raw = Buffer.from(f.data);
    const data = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(DOS_TIME, 12);
    ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

module.exports = { bumpVersion, zip, crc32 };

// ---- release: one version everywhere, checks first, then a zip

const normal = (v) => {
  const n = String(v).split('.');
  while (n.length < 3) n.push('0');
  return n.join('.');
};
// `local VERSION = "1.2.3"` and the like. Names such as MIN_VERSION or DataVersion are something else.
const LUA_VERSION = /^([ \t]*(?:local[ \t]+)?(?:plugin_?|script_?)?version[ \t]*=[ \t]*)(["'])(\d+\.\d+(?:\.\d+)?)\2/gim;
const luaVersions = (text) => [...text.matchAll(LUA_VERSION)].map((m) => m[3]);
const setLuaVersion = (text, v) => text.replace(LUA_VERSION, (all, pre, q) => `${pre}${q}${v}${q}`);

const PLUGIN_TAG = /<Plugin\b[^>]*>/g;
const manifestVersions = (xml) => (xml.match(PLUGIN_TAG) || []).map((t) => (/\bVersion="([^"]*)"/.exec(t) || [])[1]).filter(Boolean);
const setManifestVersion = (xml, v) =>
  xml.replace(PLUGIN_TAG, (t) => (/\bVersion="[^"]*"/.test(t) ? t.replace(/\bVersion="[^"]*"/, `Version="${v}"`) : t.replace(/^<Plugin\b/, `<Plugin Version="${v}"`)));

function nextVersion(version, part) {
  const nums = normal(version).split('.').map(Number);
  if (nums.length !== 3 || nums.some((n) => !Number.isInteger(n) || n < 0)) throw new Error(`"${version}" is not a version like 1.2.3.`);
  const at = PARTS.indexOf(part);
  if (at >= 0) {
    nums[at] += 1;
    for (let i = at + 1; i < 3; i++) nums[i] = 0;
  }
  return nums.join('.');
}

// Where the version is written now. {version, error}: error when two places disagree. '' when there is none.
function readVersion({ xml, ma2, files }) {
  const found = [];
  if (!ma2) manifestVersions(xml).forEach((v) => found.push({ where: 'the manifest', v }));
  for (const f of files) luaVersions(f.text).forEach((v) => found.push({ where: f.name, v }));
  if (!found.length) return { version: '', error: '' };
  const other = found.find((f) => normal(f.v) !== normal(found[0].v));
  if (other) return { version: '', error: `The version numbers disagree: ${found[0].where} says ${found[0].v}, ${other.where} says ${other.v}. Make them the same, then release again.` };
  return { version: normal(found[0].v), error: '' };
}

// Things that work but were probably not meant to ship: [{line (0-based), message}].
function leftovers(text) {
  const out = [];
  text.split(/\r?\n/).forEach((l, line) => {
    const note = /--.*\b(TODO|FIXME|DEBUG)\b/.exec(l);
    if (note) out.push({ line, message: `a ${note[1]} note is still here` });
    const code = l.replace(/--.*$/, '');
    if (/(^|[^\w.:])print\s*\(/.test(code)) out.push({ line, message: 'print() is usually left over from testing' });
    if (/:Dump\s*\(/.test(code)) out.push({ line, message: ':Dump() prints a lot and is slow' });
  });
  return out;
}

// The version in the first line of a released Lua file that does not carry one itself.
function stampHeader(text, name, version) {
  if (luaVersions(text).length) return text;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(nl);
  const line = `-- ${name} ${version}`;
  if (new RegExp(`^--\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s+v?\\d+(\\.\\d+)+)?\\s*$`).test(lines[0])) lines[0] = line;
  else lines.unshift(line);
  return lines.join(nl);
}

// Everything a release writes, worked out before anything is written.
// files: [{name, text}] (the Lua files), extras: [{name, data}] (README, licence, changelog).
function planRelease({ name, xml, manifestName, ma2, files, extras = [], part = 'none', version: given = '' }) {
  const now = readVersion({ xml, ma2, files });
  if (now.error) throw new Error(now.error);
  const from = now.version || normal(given || '0.1.0');
  const version = nextVersion(from, part);
  const sources = files.map((f) => ({ name: f.name, text: setLuaVersion(f.text, version), changed: false }));
  sources.forEach((s, i) => (s.changed = s.text !== files[i].text));
  const newXml = ma2 ? xml : setManifestVersion(xml, version);
  const folder = `${name}-${version}`;
  return {
    from,
    version,
    folder,
    zipName: `${folder}.zip`,
    xml: newXml,
    xmlChanged: newXml !== xml,
    sources,
    entries: (compiled = {}) => [
      { name: `${folder}/${manifestName}`, data: newXml },
      ...sources.map((s) => ({ name: `${folder}/${s.name}`, data: compiled[s.name] || stampHeader(s.text, name, version) })),
      ...extras.map((e) => ({ name: `${folder}/${e.name}`, data: e.data })),
    ],
  };
}

// README, licence and changelog files that belong with a plugin.
const isExtra = (file) => /^(readme|licen[cs]e|changelog|manual)([._ -].*)?$/i.test(file) && !/\.(lua|xml|zip)$/i.test(file);

module.exports = { ...module.exports, planRelease, readVersion, leftovers, stampHeader, isExtra, nextVersion };
