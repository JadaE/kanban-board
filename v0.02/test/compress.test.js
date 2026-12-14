/* gzip + ETag/304 for /api/board and static files, and that auth still guards them.
   Uses an obvious fake token only. Run: node test/compress.test.js */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {spawn} = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const TOKEN = 'fake-test-token-not-a-secret-xxx';
const assert = (c, m) => { if (!c) throw new Error(m); };
let failed = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function get(port, p, headers, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: p, method: method || 'GET', headers: headers || {}}, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}));
    });
    req.on('error', reject);
    req.end();
  });
}
const auth = extra => Object.assign({Authorization: 'Bearer ' + TOKEN}, extra || {});
const GZ = {'Accept-Encoding': 'gzip'};

function put(port, id, title) {
  const data = JSON.stringify({id, title, notes: 'x'.repeat(200), column: 'todo', updatedAt: Date.now()});
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: '/api/card/' + id, method: 'PUT', headers: auth({'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data)})}, res => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(data);
  });
}

async function check(name, fn) {
  try { console.log('PASS', name, (await fn()) || ''); }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}

(async () => {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-gzip-'));
  const child = spawn(process.execPath, [SERVER], {env: Object.assign({}, process.env, {PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, AUTH_TOKEN: TOKEN, PERSIST_DEBOUNCE_MS: '0'}), stdio: ['ignore', 'pipe', 'pipe']});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not listen')), 5000);
    child.stdout.on('data', d => { if (/on http/.test(String(d))) { clearTimeout(timer); resolve(); } });
    child.once('exit', c => reject(new Error('server exited ' + c)));
  });
  try {
    for (let i = 0; i < 12; i++) await put(port, 'c' + i, 'Card ' + i);

    let etag = '';
    await check('/api/board is gzipped when asked and unzips to the same board', async () => {
      const plain = await get(port, '/api/board', auth());
      const zipped = await get(port, '/api/board', auth(GZ));
      assert(!plain.headers['content-encoding'], 'plain request got an encoding');
      assert(zipped.headers['content-encoding'] === 'gzip', 'not gzipped');
      assert(/Accept-Encoding/i.test(zipped.headers.vary || ''), 'missing Vary');
      const json = JSON.parse(zlib.gunzipSync(zipped.body).toString('utf8'));
      assert(json.cards.length === 12, 'cards ' + json.cards.length);
      assert(zipped.body.length < plain.body.length, 'gzip is not smaller');
      assert(Number(zipped.headers['content-length']) === zipped.body.length, 'bad content-length');
      etag = zipped.headers.etag;
      assert(etag, 'no ETag');
      return plain.body.length + ' -> ' + zipped.body.length + ' bytes';
    });

    await check('/api/board answers 304 when the ETag still matches, 200 after a change', async () => {
      const same = await get(port, '/api/board', auth({'If-None-Match': etag}));
      assert(same.status === 304 && same.body.length === 0, 'status ' + same.status);
      await put(port, 'c99', 'Changed');
      const changed = await get(port, '/api/board', auth({'If-None-Match': etag}));
      assert(changed.status === 200 && changed.headers.etag !== etag, 'not refreshed');
    });

    await check('static page is gzipped, has an ETag, and gives 304', async () => {
      for (const p of ['/', '/sw.js']) {
        const first = await get(port, p, auth(GZ));
        assert(first.status === 200, p + ' status ' + first.status);
        assert(first.headers.etag, p + ' no ETag');
        if (p === '/') {
          assert(first.headers['content-encoding'] === 'gzip', 'page not gzipped');
          assert(zlib.gunzipSync(first.body).toString('utf8').includes('<title>Kanban Board</title>'), 'bad body');
          assert(/kanban_token=/.test(String(first.headers['set-cookie'])), 'cookie refresh missing');
        }
        const again = await get(port, p, auth({'If-None-Match': first.headers.etag}));
        assert(again.status === 304 && again.body.length === 0, p + ' not 304: ' + again.status);
      }
    });

    await check('HEAD matches GET headers and sends no body', async () => {
      const head = await get(port, '/', auth(GZ), 'HEAD');
      assert(head.status === 200 && head.body.length === 0, 'status/body');
      assert(head.headers['content-encoding'] === 'gzip', 'no gzip header on HEAD');
    });

    await check('no token still means redirect or 401, never 304 or content', async () => {
      const page = await get(port, '/', GZ);
      assert(page.status === 302 && /^\/login/.test(page.headers.location), 'page status ' + page.status);
      const pageTag = await get(port, '/', {'If-None-Match': '*'});
      assert(pageTag.status === 302, 'page with If-None-Match: ' + pageTag.status);
      const api = await get(port, '/api/board', {'If-None-Match': etag});
      assert(api.status === 401 && api.body.toString() === '{"error":"unauthorized"}', 'api status ' + api.status);
      const health = await get(port, '/healthz', GZ);
      assert(health.status === 401, 'healthz status ' + health.status);
    });
  } finally {
    child.kill('SIGKILL');
  }
  console.log(failed ? failed + ' FAILED' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
