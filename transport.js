const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const ENTRY_LIMIT = 3000;
// Folders of the system: nothing inside them is renamed, moved or deleted.
const SYSTEM_FOLDERS = /^\/(bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|tmp|usr|var\/(lib|log|run|spool))(\/|$)/;

function quote(value) { return "'" + String(value).replace(/'/g, "'\"'\"'") + "'"; }
function fail(code, message) { return Object.assign(new Error(message), { code }); }
function remotePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value) || value.split('/').includes('..')) {
    throw fail('BAD_PATH', 'La destinació ha de ser una ruta absoluta sense controls ni ..');
  }
  const normalized = path.posix.normalize(value).replace(/\/+$/, '') || '/';
  if (['/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'].includes(normalized)) {
    throw fail('PROTECTED_PATH', 'Tria una carpeta de destinació específica.');
  }
  return normalized;
}
// A path whose contents may be changed, and a plain name inside it.
function editablePath(value) {
  const target = remotePath(value);
  if (SYSTEM_FOLDERS.test(target)) throw fail('PROTECTED_PATH', 'Aquesta carpeta és del sistema.');
  return target;
}
function entryName(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\/\x00-\x1f\x7f]/.test(value)) throw fail('BAD_NAME', 'Nom no vàlid.');
  return value;
}
function home(value) { return value?.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value; }
function sshArgs(profile) {
  if (!profile || !/^[a-zA-Z0-9_.-]+$/.test(profile.user || '') || profile.user.startsWith('-') ||
      !/^[a-zA-Z0-9_.:\[\]-]+$/.test(profile.host || '') || profile.host.startsWith('-')) throw new Error('Perfil SSH invàlid.');
  const port = Number(profile.port ?? 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port SSH invàlid.');
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'StrictHostKeyChecking=yes', '-p', String(port)];
  if (profile.identityFile) args.push('-i', home(profile.identityFile));
  if (profile.knownHosts) {
    // ssh splits this option on whitespace, so the path must be quoted.
    const file = home(profile.knownHosts);
    if (/["\x00-\x1f]/.test(file)) throw new Error('Ruta de knownHosts invàlida.');
    args.push('-o', `UserKnownHostsFile="${file}"`);
  }
  return args;
}

// Each batch owns cancellation and its children, including preparation commands.
function createTransport({ spawn = cp.spawn, ssh = '/usr/bin/ssh', rsync = '/usr/bin/rsync', activeUploads = new Map() } = {}) {
  let batch = null;
  function beginBatch() {
    if (batch) throw new Error('Ja hi ha una pujada en curs.');
    batch = { cancelled: false, children: new Set() };
  }
  function endBatch() { batch = null; }
  function check(token) { if (token?.cancelled) throw fail('CANCELLED', 'Pujada cancel·lada.'); }
  async function cancel() {
    if (!batch) return;
    batch.cancelled = true;
    await Promise.all([...batch.children].map(proc => new Promise(resolve => {
      proc.once('close', resolve);
      proc.kill('SIGINT');
      const timer = setTimeout(() => proc.kill('SIGKILL'), 3000);
      timer.unref?.(); // DOM timers are numbers without unref
      proc.once('close', () => clearTimeout(timer));
    })));
  }
  function run(command, args, { token = batch, uploadId, onData } = {}) {
    return new Promise((resolve, reject) => {
      check(token);
      const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
      token?.children.add(proc);
      if (uploadId) activeUploads.set(uploadId, { proc });
      let stdout = '', stderr = '';
      // Decode as a stream: a name must never be cut in the middle of a character.
      proc.stdout.setEncoding?.('utf8');
      proc.stderr.setEncoding?.('utf8');
      proc.stdout.on('data', data => { const text = data.toString(); stdout = (stdout + text).slice(-1024 * 1024); onData?.(text); });
      proc.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-65536); });
      proc.once('error', err => reject(new Error(`No s'ha pogut executar ${command}: ${err.message}`)));
      proc.once('close', code => {
        token?.children.delete(proc);
        if (uploadId) activeUploads.delete(uploadId);
        if (token?.cancelled) reject(fail('CANCELLED', 'Pujada cancel·lada.'));
        else if (code === 0) resolve(stdout.trim());
        else reject(new Error(`${path.basename(command)} exit ${code}\n${stderr.trim()}\n${stdout.trim()}`));
      });
    });
  }
  function remote(profile, command, token = batch, onData) {
    return run(ssh, [...sshArgs(profile), `${profile.user}@${profile.host}`, command], { token, onData });
  }
  // standalone: not part of the running upload, so stopping that one doesn't affect it.
  async function ensureRemoteDir(profile, value, { standalone = false } = {}) {
    const target = remotePath(value);
    const cmd = `P=${quote(target)}; if [ -e "$P" ] && [ ! -d "$P" ]; then printf 'NOT_A_DIR:%s\\n' "$P" >&2; exit 2; fi; mkdir -p -- "$P" && cd -- "$P" && pwd -P`;
    return remotePath(await remote(profile, cmd, standalone ? null : batch));
  }
  async function sync(profile, args, uploadId, onProgress) {
    args = ['-a', '--human-readable', '--progress', '--timeout=60', '--exclude=.DS_Store', '--exclude=._*', '-e', [ssh, ...sshArgs(profile)].map(quote).join(' '), ...args];
    let buffer = '';
    await run(rsync, args, { uploadId, onData(text) {
      buffer += text.replace(/\r/g, '\n');
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        const m = line.trim().match(/^([\d.,]+[kKMGTPE]?B?)\s+(\d+)%\s+(\S+\/s)\s+(\d+:\d+(?::\d+)?)/);
        if (!m) {
          // The other lines name the file being sent, apart from folders and rsync's own remarks.
          const file = line.trim();
          if (file && !file.endsWith('/') && !/^(sending|receiving|building|created|skipping|Transfer starting|sent \S+ bytes|total size is)/.test(file)) onProgress?.({ file });
          continue;
        }
        const check = line.match(/to-check=(\d+)\/(\d+)/);
        const unit = m[1].match(/[kKMGTPE]/)?.[0].toUpperCase();
        const transferredBytes = parseFloat(m[1].replace(/,/g, '')) * (unit ? 1024 ** ('KMGTPE'.indexOf(unit) + 1) : 1);
        onProgress?.({ transferredBytes, percent: Number(m[2]), speed: m[3], eta: m[4], check: check && { index: Number(check[1]), total: Number(check[2]) } });
      }
    }});
  }
  const remoteSpec = (profile, value) => `${profile.user}@${profile.host}:${quote(value)}`;
  async function uploadFile(profile, localFile, destination, uploadId, onProgress) {
    await sync(profile, ['--', localFile, remoteSpec(profile, remotePath(destination) + '/')], uploadId, onProgress);
  }
  async function uploadFolder(profile, localDir, destination, uploadId, onProgress) {
    const target = await ensureRemoteDir(profile, remotePath(destination) + '/' + path.basename(localDir));
    await uploadFile(profile, localDir.replace(/\/+$/, '') + '/', target, uploadId, folderProgress(onProgress));
  }
  // Per-file progress is meaningless for a folder, so use the position in the file list.
  // openrsync counts up and the older Apple rsync counts down: wait for two values to tell.
  function folderProgress(onProgress) {
    let last = null, up = null;
    return ({ file, speed, check }) => {
      if (file) return onProgress?.({ file });
      let percent = null;
      if (check?.total) {
        if (last !== null && check.index !== last) up = check.index > last;
        last = check.index;
        if (up !== null) percent = Math.min(99, Math.round(100 * (up ? check.index : check.total - check.index) / check.total));
      }
      onProgress?.({ speed, percent });
    };
  }
  // Copies a remote file or folder to localPath, which must not exist yet.
  async function download(profile, dir, name, isFolder, localPath, id, onProgress) {
    const source = `${remotePath(dir)}/${entryName(name)}`;
    if (isFolder) return sync(profile, ['--', remoteSpec(profile, source + '/'), localPath.replace(/\/+$/, '') + '/'], id, folderProgress(onProgress));
    // A link to a file is downloaded as the file itself.
    return sync(profile, ['-L', '--', remoteSpec(profile, source), localPath], id, onProgress);
  }
  // One level of a remote folder, folders first. Hidden entries are left out.
  // Links are shown as what they point to. stat differs between Linux (-c) and BSD or macOS (-f).
  async function browse(profile, value) {
    const target = remotePath(value);
    const out = await remote(profile, `export LC_ALL=C; P=${quote(target)}; if [ ! -e "$P" ]; then echo MISSING; exit 0; fi; `
      + `if [ ! -d "$P" ]; then printf 'NOT_A_DIR:%s\\n' "$P" >&2; exit 2; fi; cd -- "$P" && ls -1 . >/dev/null || exit 3; `
      + `if stat -c %s . >/dev/null 2>&1; then o=-c; f='%f %s %Y %n'; else o=-f; f='%Xp %z %m %N'; fi; `
      + `{ find -L . -mindepth 1 -maxdepth 1 -type d -not -name '.*' -exec stat -L $o "$f" {} +; `
      + `find -L . -mindepth 1 -maxdepth 1 -not -type d -not -name '.*' -exec stat -L $o "$f" {} +; } 2>/dev/null | head -n ${ENTRY_LIMIT + 1}; echo END`, null);
    if (out === 'MISSING') return { path: target, missing: true, entries: [], truncated: false };
    const entries = [];
    for (const line of out.split('\n')) {
      const m = line.match(/^([0-9a-f]+) (\d+) (-?\d+) \.\/(.+)$/i);
      if (!m) continue;
      const dir = (parseInt(m[1], 16) & 0xf000) === 0x4000;
      entries.push({ name: m[4], dir, size: dir ? null : Number(m[2]), mtime: Number(m[3]) * 1000 });
    }
    return { path: target, missing: false, entries: entries.slice(0, ENTRY_LIMIT), truncated: entries.length > ENTRY_LIMIT };
  }
  // Where the server puts this user on logging in.
  const homeFolder = async profile => remotePath(await remote(profile, 'cd && pwd -P', null));
  const test = profile => remote(profile, 'exit 0', null);
  // Which of these names are already in the folder.
  async function existing(profile, value, names) {
    const target = remotePath(value);
    const found = [];
    for (let start = 0; start < names.length; start += 200) {
      const chunk = names.slice(start, start + 200);
      const out = await remote(profile, `P=${quote(target)}; i=0; for n in ${chunk.map(quote).join(' ')}; do if [ -e "$P/$n" ] || [ -L "$P/$n" ]; then echo $i; fi; i=$((i+1)); done`, null);
      found.push(...out.split('\n').filter(Boolean).map(index => chunk[Number(index)]));
    }
    return found;
  }
  // Moves entries to another folder, or renames one. Never replaces anything.
  async function relocate(profile, fromDir, toDir, pairs) {
    const from = editablePath(fromDir), to = editablePath(toDir);
    for (const [name, newName] of pairs) {
      entryName(name); entryName(newName);
      if (`${to}/`.startsWith(`${from}/${name}/`)) throw fail('INTO_ITSELF', 'Una carpeta no es pot moure dins d’ella mateixa.');
    }
    const taken = await existing(profile, to, pairs.map(pair => pair[1]));
    if (taken.length) throw Object.assign(fail('EXISTS', `Ja existeix: ${taken.join(', ')}`), { names: taken });
    for (let start = 0; start < pairs.length; start += 100) {
      const list = pairs.slice(start, start + 100).flat().map(quote).join(' ');
      await remote(profile, `F=${quote(from)}; T=${quote(to)}; [ -d "$T" ] || { echo "NOT_A_DIR:$T" >&2; exit 2; }; set -- ${list}; `
        + `while [ $# -gt 1 ]; do if [ -e "$T/$2" ] || [ -L "$T/$2" ]; then printf 'EXISTS:%s\\n' "$2" >&2; exit 4; fi; mv -- "$F/$1" "$T/$2" || exit 5; shift 2; done`, null);
    }
  }
  const rename = (profile, dir, name, newName) => relocate(profile, dir, dir, [[name, newName]]);
  const move = (profile, dir, names, toDir) => relocate(profile, dir, toDir, names.map(name => [name, name]));
  // Deletes for good. A link is removed without touching what it points to.
  async function remove(profile, dir, names, onFile) {
    const target = editablePath(dir);
    names.forEach(entryName);
    for (let start = 0; start < names.length; start += 100) {
      const list = names.slice(start, start + 100).map(quote).join(' ');
      let buffer = '';
      const onData = text => {
        buffer += text;
        const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          // Linux writes: removed '/path'. macOS and BSD write the path alone.
          const file = line.replace(/^removed (?:directory )?(['"])(.*)\1$/, '$2').replaceAll(`'\\''`, `'`);
          if (file.startsWith(`${target}/`)) onFile?.(file.slice(target.length + 1));
        }
      };
      // Some small systems have no rm -v: try it first on a name that doesn't exist.
      await remote(profile, `export LC_ALL=C; D=${quote(target)}; o=-rfv; rm $o -- "$D/.server-uploader-none-$$" >/dev/null 2>&1 || o=-rf; for n in ${list}; do if [ ! -e "$D/$n" ] && [ ! -L "$D/$n" ]; then printf 'NOT_FOUND:%s\\n' "$n" >&2; exit 6; fi; rm $o -- "$D/$n" || exit 5; done`, null, onData);
    }
  }
  async function runPool(items, limit, worker) {
    const token = batch;
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try { check(token); results[index] = { status: 'fulfilled', value: await worker(items[index]) }; }
        catch (reason) { results[index] = { status: 'rejected', reason }; }
      }
    }));
    return results;
  }
  return { beginBatch, endBatch, cancel, runPool, uploadFile, uploadFolder, download, ensureRemoteDir, browse, existing, test, homeFolder, rename, move, remove };
}
module.exports = { createTransport, quote, remotePath, sshArgs, SYSTEM_FOLDERS };
