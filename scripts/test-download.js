'use strict';
// Model downloads: a file appears only when it is whole and is the expected one, and every failure ends with a message
// the user can act on. Uses a small server on this computer, so it needs no network.
//   node scripts/test-download.js   (part of npm run smoke)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { download, explain } = require('../src/main/download');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-download-'));
let failed = 0, n = 0;
async function test(name, fn) { try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }

const body = crypto.randomBytes(300000), expect = { size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
const server = http.createServer((q, r) => {
  if (q.url === '/moved') { r.writeHead(302, { location: '/file' }); return r.end(); }
  if (q.url === '/file') { r.writeHead(200, { 'content-length': body.length }); return r.end(body); }
  if (q.url === '/block-page') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<h1>Blocked by your office</h1>'); }
  if (q.url === '/changed') { const b = Buffer.from(body); b[1000] ^= 1; r.writeHead(200, { 'content-length': b.length }); return r.end(b); }
  if (q.url === '/cut') { r.writeHead(200, { 'content-length': body.length }); r.write(body.subarray(0, 100000)); return setTimeout(() => r.destroy(), 50); }
  if (q.url === '/stuck') { r.writeHead(200, { 'content-length': body.length }); return r.write(body.subarray(0, 1000)); }
  r.writeHead(404); return r.end('no');
});

(async () => {
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, opts) => { const dest = path.join(tmp, `é ${n++}.bin`); let err = null, got = 0; try { await download(base + p, dest, expect, (k) => { got += k; }, opts); } catch (e) { err = e; } return { dest, err, got }; };
  const fails = async (p, re, opts) => { const r = await get(p, opts); assert.ok(r.err, 'did not fail'); assert.match(r.err.message, re); assert.ok(!fs.existsSync(r.dest) && !fs.existsSync(r.dest + '.part'), 'left a file behind'); };

  await test('a file is saved whole, also after a redirect', async () => {
    for (const p of ['/file', '/moved']) { const r = await get(p); assert.ifError(r.err); assert.ok(fs.readFileSync(r.dest).equals(body)); assert.strictEqual(r.got, body.length); assert.ok(!fs.existsSync(r.dest + '.part')); }
  });
  await test('a changed file is not used', () => fails('/changed', /did not match its expected fingerprint/));
  await test('a network’s "blocked" page is not taken for the file', () => fails('/block-page', /interrupted|fingerprint/));
  await test('a download that is cut off leaves nothing behind', () => fails('/cut', /was interrupted/));
  await test('a download that goes quiet is given up', () => fails('/stuck', /stopped responding/, { stallMs: 300 }));
  await test('a missing file is reported', () => fails('/nothing', /HTTP 404/));
  await test('certificate problems are put in plain words, with the code', () => {
    const node = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }) });
    assert.match(explain(node).message, /does not trust.*\(SELF_SIGNED_CERT_IN_CHAIN\)$/);
    assert.match(explain(new Error('net::ERR_CERT_AUTHORITY_INVALID')).message, /does not trust.*\(ERR_CERT_AUTHORITY_INVALID\)$/);
    assert.match(explain(new Error('net::ERR_CERT_DATE_INVALID')).message, /date and time/);
    assert.match(explain(new Error('net::ERR_INTERNET_DISCONNECTED')).message, /internet connection/);
    const other = new Error('ENOSPC: no space left on device, write'); assert.strictEqual(explain(other), other);
  });
  await test('nothing else in the app makes its own connections or turns certificate checking off', () => {
    const dir = path.join(__dirname, '..', 'src', 'main');
    for (const f of fs.readdirSync(dir)) {
      const s = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.ok(!/require\(['"](node:)?https?['"]\)|rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|setCertificateVerifyProc|ignore-certificate-errors/.test(s), f);
    }
  });

  server.closeAllConnections(); server.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(failed ? `\n${failed} test(s) failed` : '\nAll download checks passed');
  process.exit(failed ? 1 : 0);
})();
