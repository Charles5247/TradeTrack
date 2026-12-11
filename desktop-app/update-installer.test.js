const assert = require('node:assert/strict');
const test = require('node:test');
const { validateUpdate } = require('./update-installer');

const valid = {
  version: '1.0.3',
  download_url: 'https://github.com/Charles5247/TradeTrack/releases/download/v1.0.3/TracKasuwa-Setup-1.0.3.exe',
  sha256: 'a'.repeat(64),
};

test('accepts only matching project release metadata with a SHA-256 digest', () => {
  assert.ok(validateUpdate(valid));
  assert.equal(validateUpdate({ ...valid, sha256: null }), null);
  assert.equal(validateUpdate({ ...valid, version: '1.0.4' }), null);
  assert.equal(validateUpdate({ ...valid, download_url: valid.download_url.replace('Charles5247', 'attacker') }), null);
  assert.equal(validateUpdate({ ...valid, download_url: valid.download_url + '?download=1' }), null);
  assert.equal(validateUpdate({ ...valid, download_url: valid.download_url.replace('https:', 'http:') }), null);
});
