const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createTransport, quote, remotePath, sshArgs } = require('../transport');
const profile = { user: 'tester', host: 'localhost', identityFile: '/tmp/key with space', knownHosts: '/tmp/known hosts' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uploader-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ssh = path.join(dir, 'fake-ssh');
  // Emulate only the SSH transport locally, using the real system rsync on both ends.
  fs.writeFileSync(ssh, `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n case "$1" in\n -o|-p|-i) shift 2;;\n *@*) shift; break;;\n *) exit 99;;\n esac\ndone\nexec /bin/sh -c "$*"\n`, { mode: 0o700 });
  return { dir, transport: createTransport({ ssh }) };
}
test('remote quoting preserves shell metacharacters literally', () => {
  const value = "space ' quote $(printf hacked) `id` ; & \"";
  assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${quote(value)}`], { encoding: 'utf8' }), value);
  for (const value of ['/', '/tmp/../etc', '/tmp/a\nb', 'relative']) assert.throws(() => remotePath(value));
  assert.equal(remotePath('/tmp/a//b/'), '/tmp/a/b');
});
test('SSH is non-interactive and validates host, port and known-hosts setting', () => {
  const args = sshArgs(profile);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  // ssh splits this option on whitespace unless the path is quoted.
  assert.ok(args.includes('UserKnownHostsFile="/tmp/known hosts"'));
  assert.throws(() => sshArgs({ ...profile, knownHosts: '/tmp/a"b' }));
  assert.throws(() => sshArgs({ ...profile, host: '-oProxyCommand=id' }));
  assert.throws(() => sshArgs({ ...profile, port: 99999 }));
});
test('real system rsync uploads files and folders with special characters and preserves originals', async t => {
  const { dir, transport } = fixture(t);
  const source = path.join(dir, "source ' $(false) & spaces"); fs.mkdirSync(source);
  const file = path.join(source, "hello ' $x.txt"); fs.writeFileSync(file, 'payload\n');
  fs.writeFileSync(path.join(source, '.DS_Store'), 'excluded');
  const destination = path.join(dir, "destination ' $(false) & spaces");
  transport.beginBatch();
  const resolved = await transport.ensureRemoteDir(profile, destination);
  await transport.uploadFile(profile, file, resolved, 'one');
  assert.equal(fs.readFileSync(path.join(destination, path.basename(file)), 'utf8'), 'payload\n');
  await transport.uploadFolder(profile, source, resolved, 'folder');
  assert.equal(fs.readFileSync(path.join(destination, path.basename(source), path.basename(file)), 'utf8'), 'payload\n');
  assert.equal(fs.existsSync(path.join(destination, path.basename(source), '.DS_Store')), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'payload\n');
  transport.endBatch();
});
test('pool waits for all jobs and continues after failure without exceeding limit', async () => {
  const transport = createTransport(); transport.beginBatch();
  let active = 0, maximum = 0, completed = 0;
  const results = await transport.runPool([0,1,2,3,4,5], 3, async n => {
    active++; maximum = Math.max(active, maximum);
    await new Promise(r => setTimeout(r, n === 0 ? 1 : 15)); active--; completed++;
    if (n === 0) throw new Error('expected failure'); return n;
  });
  assert.equal(completed, 6); assert.equal(maximum, 3);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  transport.endBatch();
});
test('missing executable rejects rather than crashing or hanging', async () => {
  const transport = createTransport({ ssh: '/nonexistent/uploader-ssh' });
  await assert.rejects(transport.browse(profile, '/tmp/x'), /No s'ha pogut executar/);
});
test('cancel stops pending queue and waits for active process to close', async () => {
  let launched = 0;
  const transport = createTransport({ spawn: () => { launched++; return spawn('/bin/sleep', ['30']); } });
  transport.beginBatch();
  const work = transport.runPool([1,2,3,4], 1, () => transport.ensureRemoteDir(profile, '/tmp/destination'));
  await new Promise(r => setTimeout(r, 30));
  await transport.cancel();
  const results = await work;
  assert.equal(launched, 1); assert.equal(results.filter(r => r.status === 'rejected').length, 4);
  transport.endBatch();
});

test('cancel works where timers are plain numbers, as in the Electron preload', async t => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const timers = new Map(); let id = 0;
  t.after(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
  const transport = createTransport({ spawn: () => spawn('/bin/sleep', ['30']) });
  transport.beginBatch();
  const work = assert.rejects(transport.ensureRemoteDir(profile, '/tmp/destination'), /cancel/);
  await new Promise(r => realSet(r, 30));
  globalThis.setTimeout = (...args) => { timers.set(++id, realSet(...args)); return id; };
  globalThis.clearTimeout = value => { realClear(timers.get(value)); timers.delete(value); };
  await transport.cancel();
  await work;
  assert.equal(timers.size, 0);
  transport.endBatch();
});

test('browse lists one level and existing finds only names already there', async t => {
  const { dir, transport } = fixture(t);
  const root = path.join(dir, "root ' é"); fs.mkdirSync(path.join(root, 'b dir', 'deeper'), { recursive: true });
  fs.mkdirSync(path.join(root, 'a10')); fs.mkdirSync(path.join(root, 'a2')); fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, "it's $(x).txt"), ''); fs.writeFileSync(path.join(root, '.env'), '');
  fs.symlinkSync(path.join(root, 'b dir'), path.join(root, 'link'));
  const listing = await transport.browse(profile, root);
  assert.deepEqual(listing.dirs, ['a2', 'a10', 'b dir', 'link']);
  assert.deepEqual(listing.files, ["it's $(x).txt"]);
  assert.equal((await transport.browse(profile, path.join(root, 'nope'))).missing, true);
  await assert.rejects(transport.browse(profile, path.join(root, "it's $(x).txt")), /NOT_A_DIR/);
  fs.mkdirSync(path.join(root, 'empty'));
  assert.deepEqual((await transport.browse(profile, path.join(root, 'empty'))).dirs, []);
  assert.deepEqual(await transport.existing(profile, root, ['new', "it's $(x).txt", 'a2']), ["it's $(x).txt", 'a2']);
  await assert.rejects(transport.browse(profile, '/etc'), { code: 'PROTECTED_PATH' });
});

test('folder progress follows the file list whichever way rsync counts', async () => {
  for (const order of [[1, 2, 3], [3, 2, 1]]) {
    const { EventEmitter } = require('node:events');
    let call = 0;
    const transport = createTransport({ spawn: () => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
      const first = call++ === 0;
      setImmediate(() => {
        if (first) proc.stdout.emit('data', '/srv/www/site\n');
        else for (const n of order) proc.stdout.emit('data', `  3000 100%  76.92MB/s   00:00:00 (xfer#1, to-check=${n}/4)\n`);
        proc.emit('close', 0);
      });
      return proc;
    } });
    const seen = [];
    await transport.uploadFolder(profile, '/tmp/site', '/srv/www', 'id', p => seen.push(p.percent));
    assert.deepEqual(seen, [null, 50, 75]);
  }
});
