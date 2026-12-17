const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const FILE_LIMIT = 500;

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
  function remote(profile, command, token = batch) {
    return run(ssh, [...sshArgs(profile), `${profile.user}@${profile.host}`, command], { token });
  }
  // standalone: not part of the running upload, so stopping that one doesn't affect it.
  async function ensureRemoteDir(profile, value, { standalone = false } = {}) {
    const target = remotePath(value);
    const cmd = `P=${quote(target)}; if [ -e "$P" ] && [ ! -d "$P" ]; then printf 'NOT_A_DIR:%s\\n' "$P" >&2; exit 2; fi; mkdir -p -- "$P" && cd -- "$P" && pwd -P`;
    return remotePath(await remote(profile, cmd, standalone ? null : batch));
  }
  async function uploadFile(profile, localFile, destination, uploadId, onProgress) {
    const target = remotePath(destination);
    const args = ['-a', '--human-readable', '--progress', '--timeout=60', '--exclude=.DS_Store', '--exclude=._*', '-e', [ssh, ...sshArgs(profile)].map(quote).join(' '), '--', localFile, `${profile.user}@${profile.host}:${quote(target + '/')}`];
    let buffer = '';
    await run(rsync, args, { uploadId, onData(text) {
      buffer += text.replace(/\r/g, '\n');
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        const m = line.trim().match(/^([\d.,]+[kKMGTPE]?B?)\s+(\d+)%\s+(\S+\/s)\s+(\d+:\d+(?::\d+)?)/);
        if (!m) continue;
        const check = line.match(/to-check=(\d+)\/(\d+)/);
        const unit = m[1].match(/[kKMGTPE]/)?.[0].toUpperCase();
        const transferredBytes = parseFloat(m[1].replace(/,/g, '')) * (unit ? 1024 ** ('KMGTPE'.indexOf(unit) + 1) : 1);
        onProgress?.({ transferredBytes, percent: Number(m[2]), speed: m[3], eta: m[4], check: check && { index: Number(check[1]), total: Number(check[2]) } });
      }
    }});
    return 'UPLOAD_OK';
  }
  async function uploadFolder(profile, localDir, destination, uploadId, onProgress) {
    const target = await ensureRemoteDir(profile, remotePath(destination) + '/' + path.basename(localDir));
    // Per-file progress is meaningless for a folder, so use the position in the file list.
    // openrsync counts up and the older Apple rsync counts down: wait for two values to tell.
    let last = null, up = null;
    return uploadFile(profile, localDir.replace(/\/+$/, '') + '/', target, uploadId, ({ speed, check }) => {
      let percent = null;
      if (check?.total) {
        if (last !== null && check.index !== last) up = check.index > last;
        last = check.index;
        if (up !== null) percent = Math.min(99, Math.round(100 * (up ? check.index : check.total - check.index) / check.total));
      }
      onProgress?.({ speed, percent });
    });
  }
  // One level of a remote folder. Hidden entries are left out; files are capped.
  async function browse(profile, value) {
    const target = remotePath(value);
    const out = await remote(profile, `P=${quote(target)}; if [ ! -e "$P" ]; then echo MISSING; exit 0; fi; `
      + `if [ ! -d "$P" ]; then printf 'NOT_A_DIR:%s\\n' "$P" >&2; exit 2; fi; cd -- "$P" && ls -1 . >/dev/null || exit 3; echo DIRS; `
      + `find -L . -mindepth 1 -maxdepth 1 -type d -not -name '.*' 2>/dev/null; echo FILES; `
      + `find -L . -mindepth 1 -maxdepth 1 -not -type d -not -name '.*' 2>/dev/null | head -n ${FILE_LIMIT + 1}; exit 0`, null);
    if (out === 'MISSING') return { path: target, missing: true, dirs: [], files: [], truncated: false };
    const lines = out.split('\n');
    const split = lines.indexOf('FILES');
    const names = list => list.filter(line => line.startsWith('./')).map(line => line.slice(2)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const files = names(lines.slice(split + 1));
    return { path: target, missing: false, dirs: names(lines.slice(1, split)), files: files.slice(0, FILE_LIMIT), truncated: files.length > FILE_LIMIT };
  }
  // Which of these names are already in the folder.
  async function existing(profile, value, names) {
    const target = remotePath(value);
    const found = [];
    for (let start = 0; start < names.length; start += 200) {
      const chunk = names.slice(start, start + 200);
      const out = await remote(profile, `P=${quote(target)}; i=0; for n in ${chunk.map(quote).join(' ')}; do if [ -e "$P/$n" ]; then echo $i; fi; i=$((i+1)); done`, null);
      found.push(...out.split('\n').filter(Boolean).map(index => chunk[Number(index)]));
    }
    return found;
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
  return { beginBatch, endBatch, cancel, runPool, uploadFile, uploadFolder, ensureRemoteDir, browse, existing };
}
module.exports = { createTransport, quote, remotePath, sshArgs };
