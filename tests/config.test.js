const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { check, merge, save, sshHosts } = require('../config');
const profile = { host: 'a.example', user: 'deploy' };
const temporary = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uploader-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('importing adds servers without losing the current ones', () => {
  const current = { version: 1, remoteRoots: ['/srv/mine'], profiles: { mine: profile, same: { ...profile, host: 'old' } } };
  const merged = merge(current, { remoteRoots: ['/srv/theirs'], profiles: { same: { ...profile, host: 'new' }, other: profile } });
  assert.deepEqual(Object.keys(merged.profiles), ['mine', 'same', 'other']);
  assert.equal(merged.profiles.same.host, 'new');
  assert.deepEqual(merged.remoteRoots, ['/srv/mine']);
  assert.deepEqual(merged.profiles.other.remoteRoots, ['/srv/theirs']);
  assert.equal(merge(null, current), current);
});

test('saving validates first, keeps the previous file and is private', t => {
  const file = path.join(temporary(t), 'sub', 'config.json');
  save({ profiles: { a: profile } }, file);
  assert.throws(() => save({ profiles: { a: { host: '-oProxyCommand=x', user: 'x' } } }, file));
  assert.throws(() => save({ profiles: { ' ': profile } }, file));
  assert.throws(() => check({ profiles: {} }));
  save({ profiles: {} }, file);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(`${file}.backup`)).profiles), ['a']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('servers are read from an ssh config, without patterns or code hosting', async t => {
  const file = path.join(temporary(t), 'config');
  fs.writeFileSync(file, 'Host web shop\n  HostName 10.0.0.5\n  User deploy\n  Port 2222\nHost github.com\n  User git\nHost *\n  ServerAliveInterval 30\nHost !x *.example\n');
  const hosts = await sshHosts(file);
  assert.deepEqual(hosts.map(host => host.name), ['web', 'shop']);
  assert.deepEqual(hosts[0], { name: 'web', address: '10.0.0.5', profile: { type: 'ssh', host: 'web', port: 2222, user: 'deploy' } });
  assert.deepEqual(await sshHosts(path.join(os.tmpdir(), 'no-such-ssh-config')), []);
});
