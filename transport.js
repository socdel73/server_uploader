const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

function quote(value) { return "'" + String(value).replace(/'/g, "'\"'\"'") + "'"; }
function remotePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value) || value.split('/').includes('..')) {
    throw new Error('La destinació ha de ser una ruta absoluta sense controls ni ..');
  }
  const normalized = path.posix.normalize(value).replace(/\/+$/, '') || '/';
  if (['/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'].includes(normalized)) {
    throw new Error('Tria una carpeta de destinació específica.');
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
  function check(token) { if (token?.cancelled) throw new Error('Pujada cancel·lada.'); }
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
        if (token?.cancelled) reject(new Error('Pujada cancel·lada.'));
        else if (code === 0) resolve(stdout.trim());
        else reject(new Error(`${path.basename(command)} exit ${code}\n${stderr.trim()}\n${stdout.trim()}`));
      });
    });
  }
  function remote(profile, command, token = batch) {
    return run(ssh, [...sshArgs(profile), `${profile.user}@${profile.host}`, command], { token });
  }
  async function ensureRemoteDir(profile, value) {
    const target = remotePath(value);
    const cmd = `P=${quote(target)}; if [ -e "$P" ] && [ ! -d "$P" ]; then printf 'NOT_A_DIR:%s\\n' "$P" >&2; exit 2; fi; mkdir -p -- "$P" && cd -- "$P" && pwd -P`;
    return remotePath(await remote(profile, cmd));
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
        const unit = m[1].match(/[kKMGTPE]/)?.[0].toUpperCase();
        const transferredBytes = parseFloat(m[1].replace(/,/g, '')) * (unit ? 1024 ** ('KMGTPE'.indexOf(unit) + 1) : 1);
        onProgress?.({ transferredBytes, percent: Number(m[2]), speed: m[3], eta: m[4] });
      }
    }});
    return 'UPLOAD_OK';
  }
  async function uploadFolder(profile, localDir, destination, uploadId, onProgress) {
    const target = await ensureRemoteDir(profile, remotePath(destination) + '/' + path.basename(localDir));
    // The system rsync reports progress per file, not for the entire folder.
    return uploadFile(profile, localDir.replace(/\/+$/, '') + '/', target, uploadId, progress => onProgress?.({ ...progress, percent: 0, transferredBytes: 0, eta: '–' }));
  }
  async function listRemoteDirs(profile, root) {
    const target = remotePath(root);
    const out = await remote(profile, `P=${quote(target)}; if [ ! -d "$P" ]; then printf '__ROOT_MISSING__\\n'; exit 0; fi; find "$P" -maxdepth 2 -type d -not -path '*/.*' -print`, null);
    return { missing: out === '__ROOT_MISSING__', dirs: out === '__ROOT_MISSING__' ? [] : out.split('\n').filter(Boolean) };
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
  return { beginBatch, endBatch, cancel, runPool, uploadFile, uploadFolder, ensureRemoteDir, listRemoteDirs,
    testSSH: profile => remote(profile, 'echo CONNECT_OK && whoami && hostname', null) };
}
module.exports = { createTransport, quote, remotePath, sshArgs };
