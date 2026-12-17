const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { sshArgs } = require('./transport');

const CONFIG_DIR = path.join(os.homedir(), '.config', 'server_uploader');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

function check(config, { allowEmpty = false } = {}) {
  const profiles = config?.profiles;
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('La configuració no conté perfils.');
  if (!allowEmpty && !Object.keys(profiles).length) throw new Error('La configuració no conté perfils.');
  for (const [name, profile] of Object.entries(profiles)) {
    if (!name.trim()) throw new Error('Hi ha un perfil sense nom.');
    sshArgs(profile);
  }
  return config;
}

// Adds the imported servers to the current ones. The same name means an update.
function merge(current, imported) {
  if (!current) return imported;
  const shared = {};
  for (const key of ['remoteRoots', 'remoteDirDefault']) if (imported[key] !== undefined) shared[key] = imported[key];
  const added = Object.entries(imported.profiles).map(([name, profile]) => [name, { ...shared, ...profile }]);
  return { ...current, profiles: Object.fromEntries([...Object.entries(current.profiles), ...added]) };
}

// Keeps the previous file next to the new one.
function save(config, file = CONFIG_PATH) {
  check(config, { allowEmpty: true });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.backup`);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
}

// Servers named in ~/.ssh/config. The alias is kept as the host, so ssh goes on
// applying everything that file says about it (key, jump host and so on).
async function sshHosts(file = path.join(os.homedir(), '.ssh', 'config'), ssh = '/usr/bin/ssh') {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const aliases = new Set();
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*Host(?:\s+|\s*=\s*)(.+?)\s*$/i);
    for (const alias of m ? m[1].split(/\s+/) : []) if (/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(alias)) aliases.add(alias);
  }
  const found = await Promise.all([...aliases].map(alias => new Promise(resolve => {
    execFile(ssh, ['-F', file, '-G', alias], (error, out = '') => {
      const value = key => out.match(new RegExp(`^${key} (.+)$`, 'm'))?.[1];
      const user = value('user');
      // Code hosting accounts can't receive files.
      resolve(error || !user || user === 'git' ? null : { name: alias, address: value('hostname'), profile: { type: 'ssh', host: alias, port: Number(value('port') ?? 22), user } });
    });
  })));
  return found.filter(Boolean);
}

module.exports = { CONFIG_DIR, CONFIG_PATH, check, merge, save, sshHosts };
