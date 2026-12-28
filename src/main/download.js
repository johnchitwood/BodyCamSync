'use strict';
// The one way this app downloads a file: the speech, speaker and people-and-objects models.
//
// In the app this goes through Electron's `net`, the browser's own networking, and not Node's `https`. Node trusts only
// the list of certificate authorities built into it. An office network, VPN or antivirus that inspects secure traffic
// signs it with its own certificate, which the computer has been told to trust but Node has not, so every download there
// failed with "self signed certificate in certificate chain". `net` trusts what the computer trusts, and uses its proxy
// settings. Certificates are always checked; never turn that off here.
//
// Because such a network can also change what it passes on, a file is kept only if it is exactly the expected one.
const crypto = require('crypto');
const fs = require('fs');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

// Outside the app (scripts/smoke.js) there is no `net`.
function systemFetch(...args) { return process.versions.electron && process.type === 'browser' ? require('electron').net.fetch(...args) : fetch(...args); }

// What to tell the user about a failed connection. The code stays in the message, for whoever looks after the network.
function explain(e) {
  const text = [e && e.message, e && e.cause && e.cause.code, e && e.cause && e.cause.message].filter(Boolean).join(' ');
  const code = (text.match(/ERR_[A-Z0-9_]+|\b[A-Z]+(?:_[A-Z0-9]+)+\b|\bE[A-Z]{4,}\b/) || [])[0];
  const say = (s) => new Error(s + (code ? ` (${code})` : ''), { cause: e });
  if (/CERT_DATE_INVALID|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID/.test(text)) return say('The download was stopped because the site’s security certificate is out of date. Check that this computer’s date and time are right, then try again.');
  if (/ERR_CERT_|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|self.signed certificate/i.test(text)) return say('The download was stopped because this computer does not trust the security certificate it was given. An office network, VPN or antivirus that inspects secure traffic can cause this. Try another network, or ask whoever manages this one.');
  if (/INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN/.test(text)) return say('The download site could not be reached. Check the internet connection, then try again.');
  if (/PROXY|TUNNEL/.test(text)) return say('The download was stopped by this network’s proxy. Try another network, or ask whoever manages this one.');
  if (/CONTENT_LENGTH_MISMATCH|ERR_CONNECTION_|ERR_NETWORK_|ERR_TIMED_OUT|ECONNRESET|UND_ERR_SOCKET/.test(text)) return say('The download was interrupted. Try again.');
  return e;
}

// Downloads to `dest`, which appears only once the whole file is there and is the expected one.
// expect: { size, sha256 }, either may be left out. onBytes gets the size of each piece as it arrives.
async function download(url, dest, { size, sha256 } = {}, onBytes = () => {}, { fetch: get = systemFetch, stallMs = 60000 } = {}) {
  const part = dest + '.part', name = dest.split(/[\\/]/).pop();
  const stop = new AbortController(), stalled = new Error('The download stopped responding');
  let timer;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(stalled), stallMs); };
  try {
    alive();
    // no-store: or the browser side keeps a second copy of these large files in its cache
    const res = await get(url, { headers: { 'User-Agent': 'BodyCamSync' }, cache: 'no-store', signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const hash = crypto.createHash('sha256'), want = size || Number(res.headers.get('content-length')) || 0;
    let got = 0;
    const count = new Transform({ transform(d, _enc, next) { alive(); got += d.length; hash.update(d); onBytes(d.length); next(null, d); } });
    await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(part), { signal: stop.signal });
    if (want && got < want) throw new Error('The download was interrupted');
    if ((size && got !== size) || (sha256 && hash.digest('hex') !== sha256)) throw new Error(`${name} did not match its expected fingerprint, so it was not used.`);
    fs.renameSync(part, dest);
  } catch (e) {
    try { fs.rmSync(part, { force: true }); } catch (_) { /* written over next time */ }
    throw stop.signal.aborted ? stalled : explain(e);
  } finally { clearTimeout(timer); }
}

module.exports = { download, explain };
