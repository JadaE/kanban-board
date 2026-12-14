/* Save coalescing and shutdown flush. Uses an obvious fake token only.
   Run: node test/persist.test.js */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn} = require('child_process');

const SERVER = path.resolve(__dirname, '..', 'server.js');
const TOKEN = 'fake-test-token-not-a-secret-xxx';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error(m); };
let failed = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function start(extra) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-persist-'));
  const env = Object.assign({}, process.env, {PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, AUTH_TOKEN: TOKEN}, extra);
  const child = spawn(process.execPath, [SERVER], {env, stdio: ['ignore', 'pipe', 'pipe']});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not listen')), 5000);
    child.once('exit', c => { clearTimeout(timer); reject(new Error('server exited ' + c)); });
    child.stdout.on('data', d => { if (/on http/.test(String(d))) { clearTimeout(timer); resolve(); } });
  });
  return {child, port, dir, file: path.join(dir, 'board.json')};
}

function call(port, method, p, body) {
  const data = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: p, method, headers: {Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data)}}, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => { try { resolve({status: res.statusCode, json: JSON.parse(out)}); } catch (_) { resolve({status: res.statusCode, text: out}); } });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const put = (port, id) => call(port, 'PUT', '/api/card/' + id, {id, title: 'Card ' + id, column: 'todo', updatedAt: Date.now()});
const exited = child => new Promise(r => { if (child.exitCode != null) r(child.exitCode); else child.once('exit', c => r(c)); });
const stored = file => JSON.parse(fs.readFileSync(file, 'utf8')).cards.filter(c => !c.deleted).length;

async function check(name, fn) {
  try { console.log('PASS', name, (await fn()) || ''); }
  catch (e) { failed++; console.log('FAIL', name, '-', e.message); }
}

(async () => {
  await check('a burst of edits becomes one or two writes, not one per edit', async () => {
    const s = await start({PERSIST_DEBOUNCE_MS: '300'});
    try {
      for (let i = 0; i < 25; i++) await put(s.port, 'c' + i);
      const early = await call(s.port, 'GET', '/healthz');
      await sleep(900);
      const late = await call(s.port, 'GET', '/healthz');
      assert(late.json.persistWrites >= 1, 'nothing was written');
      assert(late.json.persistWrites <= 3, 'too many writes: ' + late.json.persistWrites);
      assert(stored(s.file) === 25, 'file has ' + stored(s.file) + ' cards');
      assert(early.json.persistWrites <= late.json.persistWrites, 'counter went backwards');
      return 'writes=' + late.json.persistWrites + ' for 25 edits';
    } finally { s.child.kill('SIGKILL'); }
  });

  await check('an edit is not written until the delay passes, then it is', async () => {
    const s = await start({PERSIST_DEBOUNCE_MS: '600'});
    try {
      await put(s.port, 'one');
      await sleep(100);
      assert(!fs.existsSync(s.file), 'written too early');
      await sleep(1000);
      assert(fs.existsSync(s.file) && stored(s.file) === 1, 'not written after delay');
    } finally { s.child.kill('SIGKILL'); }
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    await check(sig + ' saves waiting edits before exit', async () => {
      const s = await start({PERSIST_DEBOUNCE_MS: '60000'});
      await put(s.port, 'a'); await put(s.port, 'b');
      assert(!fs.existsSync(s.file), 'was written despite a long delay');
      s.child.kill(sig);
      const code = await exited(s.child);
      assert(code === 0, 'exit code ' + code);
      assert(stored(s.file) === 2, 'file has ' + (fs.existsSync(s.file) ? stored(s.file) : 'no') + ' cards');
    });
  }

  await check('board import is written right away', async () => {
    const s = await start({PERSIST_DEBOUNCE_MS: '60000'});
    try {
      const r = await call(s.port, 'PUT', '/api/board', {cards: [{id: 'x1', title: 'X', column: 'todo', updatedAt: 1}]});
      assert(r.status === 200, 'status ' + r.status);
      await sleep(300);
      assert(fs.existsSync(s.file) && stored(s.file) === 1, 'import not on disk');
    } finally { s.child.kill('SIGKILL'); }
  });

  await check('restart reads back what was flushed', async () => {
    const s = await start({PERSIST_DEBOUNCE_MS: '60000'});
    await put(s.port, 'keep');
    s.child.kill('SIGTERM'); await exited(s.child);
    const s2 = await (async () => {
      const port = await freePort();
      const child = spawn(process.execPath, [SERVER], {env: Object.assign({}, process.env, {PORT: String(port), HOST: '127.0.0.1', DATA_DIR: s.dir, AUTH_TOKEN: TOKEN}), stdio: ['ignore', 'pipe', 'pipe']});
      await new Promise(r => child.stdout.on('data', d => /on http/.test(String(d)) && r()));
      return {child, port};
    })();
    try {
      const b = await call(s2.port, 'GET', '/api/board');
      assert(b.json.cards.some(c => c.id === 'keep'), 'card missing after restart');
    } finally { s2.child.kill('SIGKILL'); }
  });

  console.log(failed ? failed + ' FAILED' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
