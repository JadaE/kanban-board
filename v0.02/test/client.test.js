/* Minimal client test: the split page files load behind the token, the board draws,
   live card updates patch one card without redrawing the rest, and the keyboard moves a card.
   Uses an obvious fake token only. Needs Chrome (CHROME=... to override). Run: node test/client.test.js */
'use strict';
const {chromium} = require(process.env.PW || 'playwright-core');
const {spawn} = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'fake-test-token-not-a-secret-xxx';
const assert = (c, m) => { if (!c) throw new Error(m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function request(port, method, p, headers, body) {
  const data = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: p, method, headers: Object.assign({'Content-Length': Buffer.byteLength(data)}, headers || {})}, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, text: out}));
    });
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
  const base = 'http://localhost:' + port + '/';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanban-client-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {env: Object.assign({}, process.env, {PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir, AUTH_TOKEN: TOKEN, PERSIST_DEBOUNCE_MS: '0'}), stdio: ['ignore', 'pipe', 'pipe']});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not listen')), 5000);
    child.stdout.on('data', d => { if (/on http/.test(String(d))) { clearTimeout(timer); resolve(); } });
    child.once('exit', c => reject(new Error('server exited ' + c)));
  });
  const auth = {Authorization: 'Bearer ' + TOKEN};
  const browser = await chromium.launch({executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox']});
  try {
    await check('style.css and app.js are served behind the token (and the page links them)', async () => {
      for (const p of ['/style.css', '/app.js']) {
        const noTok = await request(port, 'GET', p);
        assert(noTok.status === 302 && /^\/login/.test(noTok.headers.location), p + ' without token: ' + noTok.status);
        const ok = await request(port, 'GET', p, Object.assign({'Accept-Encoding': 'gzip'}, auth));
        assert(ok.status === 200 && ok.headers['content-encoding'] === 'gzip' && ok.headers.etag, p + ' with token: ' + ok.status);
      }
      assert((await request(port, 'GET', '/style.css', {Authorization: 'Bearer wrong-wrong-wrong-wrong'})).status === 302, 'wrong token not redirected');
      const page = await request(port, 'GET', '/', auth);
      assert(/href="style.css"/.test(page.text) && /src="app.js"/.test(page.text), 'page does not link the files');
      assert(!/<style|<script>/.test(page.text), 'page still has inline css or js');
    });

    const ctx = await browser.newContext({viewport: {width: 390, height: 700}, isMobile: true, hasTouch: true});
    await ctx.addCookies([{name: 'kanban_token', value: TOKEN, url: base, httpOnly: true, sameSite: 'Strict'}]);
    await ctx.addInitScript("localStorage.setItem('kanban-me','persona')");
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('dialog', d => d.accept());
    await page.goto(base);
    await page.waitForFunction(() => window.__kanban && window.__kanban.store.debug().status === 'live' && window.__kanban.state.cards.length === 9, null, {timeout: 8000});

    await check('board draws with the split files and no console errors', async () => {
      assert((await page.locator('.column').count()) === 4, 'columns');
      assert((await page.locator('.card').count()) === 9, 'cards');
      assert(errors.length === 0, errors.join('; '));
    });

    await check('the move button is easy to see and tap', async () => {
      const box = await page.locator('.menu-btn').first().boundingBox();
      assert(box.height >= 34 && box.width >= 56, 'too small: ' + box.width + 'x' + box.height);
      assert(/Move/.test(await page.locator('.menu-btn').first().innerText()), 'no visible label');
    });

    await check('a live card update changes only that card and keeps scroll, typing and focus', async () => {
      await page.evaluate(() => { document.querySelectorAll('.card').forEach(c => { c.__mark = 1; }); });
      const scrollBefore = await page.evaluate(() => { document.querySelector('#board').scrollLeft = 345; return document.querySelector('#board').scrollLeft; });
      assert(scrollBefore > 100, 'could not scroll the board sideways');
      await page.fill('[data-quick="todo"] input', 'half typed');
      const cards = (await request(port, 'GET', '/api/board', auth).then(r => JSON.parse(r.text))).cards;
      const target = cards.find(c => c.column === 'ideas');
      const edited = Object.assign({}, target, {title: 'Changed elsewhere', updatedAt: Date.now() + 5000});
      await request(port, 'PUT', '/api/card/' + target.id, Object.assign({'Content-Type': 'application/json'}, auth), edited);
      await page.waitForFunction(t => [...document.querySelectorAll('.card .title')].some(e => e.textContent === t), 'Changed elsewhere', {timeout: 5000});
      const after = await page.evaluate(id => ({
        marks: [...document.querySelectorAll('.card')].filter(c => c.__mark === 1 && c.dataset.id !== id).length,
        total: document.querySelectorAll('.card').length,
        scroll: document.querySelector('#board').scrollLeft,
        typed: document.querySelector('[data-quick="todo"] input').value,
        focused: document.activeElement === document.querySelector('[data-quick="todo"] input')
      }), target.id);
      assert(after.total === 9 && after.marks === 8, 'other cards were redrawn: ' + JSON.stringify(after));
      assert(Math.abs(after.scroll - scrollBefore) < 3, 'scroll moved to ' + after.scroll);
      assert(after.typed === 'half typed', 'typed text lost');
      assert(after.focused, 'focus lost');
    });

    await check('a live move to another column and a live delete patch the columns', async () => {
      const cards = (await request(port, 'GET', '/api/board', auth).then(r => JSON.parse(r.text))).cards;
      const mv = cards.find(c => c.column === 'ideas');
      await request(port, 'PUT', '/api/card/' + mv.id, Object.assign({'Content-Type': 'application/json'}, auth), Object.assign({}, mv, {column: 'done', updatedAt: Date.now() + 6000}));
      await page.waitForFunction(id => !!document.querySelector('.column[data-col="done"] .card[data-id="' + id + '"]'), mv.id, {timeout: 5000});
      await request(port, 'DELETE', '/api/card/' + mv.id, Object.assign({'Content-Type': 'application/json'}, auth), {updatedAt: Date.now() + 7000});
      await page.waitForFunction(id => !document.querySelector('.card[data-id="' + id + '"]'), mv.id, {timeout: 5000});
      const counts = await page.evaluate(() => [...document.querySelectorAll('.column .count')].map(e => e.textContent).join(','));
      assert(counts.split(',').reduce((a, b) => a + Number(b), 0) === 8, 'counts ' + counts);
    });

    await check('keyboard: M opens the move menu, ] moves the card right, Escape closes', async () => {
      const first = page.locator('.column[data-col="ideas"] .card').first();
      const id = await first.getAttribute('data-id');
      await first.focus();
      await page.keyboard.press('m');
      assert((await page.locator('.menu').count()) === 1, 'menu did not open');
      assert(await page.evaluate(() => !!document.activeElement.closest('.menu')), 'menu not focused');
      await page.keyboard.press('Escape');
      assert((await page.locator('.menu').count()) === 0, 'menu did not close');
      assert(await page.evaluate(i => document.activeElement.dataset.menu === i, id), 'focus did not return to the card button');
      await page.locator('.card[data-id="' + id + '"]').focus();
      await page.keyboard.press(']');
      await page.waitForFunction(i => !!document.querySelector('.column[data-col="todo"] .card[data-id="' + i + '"]'), id, {timeout: 3000});
      assert(await page.evaluate(i => document.activeElement.dataset.id === i, id), 'focus did not follow the card');
    });

    await ctx.close();
  } finally {
    await browser.close();
    child.kill('SIGKILL');
  }
  console.log(failed ? failed + ' FAILED' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
