const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LANGUAGES, translate, errorKind } = require('../i18n');

test('every language has the same texts with the same variables', () => {
  const variables = text => (text.match(/\{\w+\}/g) || []).sort().join();
  for (const table of Object.values(LANGUAGES)) {
    assert.deepEqual(Object.keys(table).sort(), Object.keys(LANGUAGES.ca).sort());
    for (const key of Object.keys(table)) assert.equal(variables(table[key]), variables(LANGUAGES.ca[key]), key);
  }
});

test('every text used by the interface exists', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const keys = [...read('index.html').matchAll(/data-i18n(?:-[a-z]+)?="([^"]+)"/g), ...read('renderer.js').matchAll(/\bt\('([\w.]+)'/g)].map(m => m[1]);
  assert.ok(keys.length > 40);
  for (const key of keys) assert.notEqual(translate('en', key, { count: 2 }), key);
});

test('errors are explained by their cause', () => {
  const cases = {
    hostKey: 'Host key verification failed.', auth: 'tester@host: Permission denied (publickey).',
    hostChanged: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
    permission: "mkdir: cannot create directory '/srv/x': Permission denied", network: 'ssh: connect to host x port 22: Operation timed out',
    notDir: 'NOT_A_DIR:/srv/x', exists: 'ssh exit 4\nEXISTS:a.txt', notFound: 'ssh exit 6\nNOT_FOUND:a.txt', space: 'write failed: No space left on device', generic: 'rsync exit 23',
  };
  for (const [kind, message] of Object.entries(cases)) assert.equal(errorKind(new Error(message)), kind);
  assert.equal(errorKind({ code: 'CANCELLED' }), 'cancelled');
});
