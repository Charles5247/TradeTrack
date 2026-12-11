const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const MAX_INSTALLER_BYTES = 300 * 1024 * 1024;
const RELEASE_HOST = 'github.com';
const ASSET_HOST = 'release-assets.githubusercontent.com';

function validateUpdate(update) {
  const version = update?.version;
  const sha256 = update?.sha256;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  if (typeof sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(sha256)) return null;
  try {
    const url = new URL(update.download_url);
    const expectedPath = `/Charles5247/TradeTrack/releases/download/v${version}/TracKasuwa-Setup-${version}.exe`;
    if (url.protocol !== 'https:' || url.hostname !== RELEASE_HOST || url.pathname !== expectedPath ||
        url.search || url.hash || url.username || url.password || url.port) return null;
    return { version, url, sha256: sha256.toLowerCase() };
  } catch {
    return null;
  }
}

function downloadResponse(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { timeout: 30000 }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        if (redirects >= 5 || !response.headers.location) return reject(new Error('Too many installer redirects'));
        let next;
        try { next = new URL(response.headers.location, url); } catch { return reject(new Error('Invalid installer redirect')); }
        if (next.protocol !== 'https:' || next.hostname !== ASSET_HOST || next.username || next.password || next.port) {
          return reject(new Error('Installer redirect is not a trusted GitHub asset'));
        }
        return downloadResponse(next, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Installer download returned HTTP ${response.statusCode}`));
      }
      resolve(response);
    });
    request.on('timeout', () => request.destroy(new Error('Installer download timed out')));
    request.on('error', reject);
  });
}

async function downloadVerifiedInstaller(update) {
  const validated = validateUpdate(update);
  if (!validated) throw new Error('Installer release metadata is incomplete or untrusted');
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'TracKasuwa-update-'));
  const file = path.join(directory, `TracKasuwa-Setup-${validated.version}.exe`);
  try {
    const response = await downloadResponse(validated.url);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const verifySize = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_INSTALLER_BYTES) return callback(new Error('Installer exceeds size limit'));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(response, verifySize, fs.createWriteStream(file, { flags: 'wx' }));
    if (!bytes || hash.digest('hex') !== validated.sha256) throw new Error('Installer checksum does not match the release');
    return file;
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { validateUpdate, downloadVerifiedInstaller };
