// Hook-level tests:
//  A. Main-process hook: run buildMainHook() in Node, hit /health, /api/slots and a Range request.
//  B. Preload hook: run buildPreloadHook() against a tiny DOM mock and inspect the generated CSS/DOM.
const fs = require('fs');
const path = require('path');
const http = require('http');
const Module = require('module');

function loadPatcher() {
  const p = path.join(__dirname, '..', 'core', 'patcher.js');
  const mod = new Module(p);
  mod.filename = p;
  mod.paths = Module._nodeModulePaths(path.dirname(p));
  mod._compile(fs.readFileSync(p, 'utf8') + '\nmodule.exports.buildPreloadHook=buildPreloadHook;module.exports.buildMainHook=buildMainHook;', p);
  return mod.exports;
}

function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: headers || {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('timeout')));
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function testMainHook(patcher) {
  console.log('== A. main hook (media server on 127.0.0.1:8321)');
  const code = patcher.buildMainHook();
  // run in this process; hook starts the HTTP server as a side effect.
  // `require` is module-scoped in the real index.pre.js, so pass it in for the test.
  new Function('require', code)(require);
  await sleep(300);
  const health = await httpGet('http://127.0.0.1:8321/health');
  console.log('  /health:', health.status, health.body.toString());
  const slots = await httpGet('http://127.0.0.1:8321/api/slots');
  console.log('  /api/slots:', slots.status, 'content-type', slots.headers['content-type'], 'len', slots.body.length);
  try { JSON.parse(slots.body.toString()); console.log('  /api/slots JSON valid'); } catch (e) { console.log('  /api/slots JSON INVALID', e.message); }
  // find a real wallpaper file
  const wpDir = require('../core/paths').WALLPAPERS_DIR;
  const files = fs.existsSync(wpDir) ? fs.readdirSync(wpDir) : [];
  console.log('  wallpapers dir files:', files);
  if (files.length) {
    const f = files[0];
    const r = await httpGet('http://127.0.0.1:8321/' + encodeURIComponent(f), { Range: 'bytes=0-99' });
    console.log('  GET /' + f + ' (Range 0-99):', r.status, 'len', r.body.length, 'content-range', r.headers['content-range'], 'type', r.headers['content-type']);
  }
  const missing = await httpGet('http://127.0.0.1:8321/nope.bin');
  console.log('  GET /nope.bin:', missing.status);
}

async function testPreloadHook(patcher) {
  console.log('== B. preload hook (DOM mock)');
  const code = patcher.buildPreloadHook();

  // ---- tiny DOM mock ----
  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(), id: '', children: [], parentNode: null, isConnected: false,
      style: {}, dataset: {}, attributes: {}, _listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
      appendChild(c) { c.parentNode = this; this.children.push(c); c.isConnected = true; return c; },
      remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); } this.isConnected = false; },
      pause() {}, play() { return Promise.resolve(); }, load() {},
      set textContent(v) { this._text = v; }, get textContent() { return this._text || ''; }
    };
    return el;
  }
  const head = makeEl('head'); head.isConnected = true;
  const body = makeEl('body'); body.isConnected = true;
  const documentElement = makeEl('html'); documentElement.isConnected = true;
  const document = {
    readyState: 'complete',
    head, body, documentElement,
    createElement: makeEl,
    addEventListener() {}
  };
  const slots = {
    revision: 12345, isOriginal: false, liquidGlass: true, transparentSidebar: true, transparentHeader: true,
    wallpaper: { type: 'video', file: 'left_wallpaper.mp4', version: 999, position: '50% 50%', darkMaskOpacity: 40, poster: 'left_poster.jpg', weId: '1', title: 'test' }
  };
  const window = { top: null };
  window.top = window;
  const location = { protocol: 'app:' };
  const fetch = (url) => Promise.resolve({ ok: true, json: () => Promise.resolve(slots) });
  const setInterval = () => 1, clearInterval = () => {};

  const fn = new Function('window', 'document', 'location', 'fetch', 'setInterval', 'clearInterval', code);
  fn(window, document, location, fetch, setInterval, clearInterval);
  await sleep(50);

  const style = head.children.find(c => c.id === 'claude-theme-style');
  console.log('  style element present:', !!style, 'css length:', style ? style.textContent.length : 0);
  if (style) {
    const css = style.textContent;
    for (const pat of ['html::before', '#claude-theme-bg-video', '#claude-theme-mask', '#claude-theme-edge', 'composer-card', 'backdrop-filter:blur(1.5px)', 'rgba(0,0,0,0.4)', 'background-position:50% 50%', 'left_poster.jpg', 'scrollbar', '.dframe-sidebar', '.epitaxy-titlebar']) {
      console.log('   contains', JSON.stringify(pat), css.includes(pat));
    }
  }
  const video = body.children.find(c => c.id === 'claude-theme-bg-video');
  console.log('  video element:', !!video, video ? video.src : '', 'poster:', video ? video.poster : '');
  console.log('  mask element:', body.children.some(c => c.id === 'claude-theme-mask'));
  console.log('  edge element:', body.children.some(c => c.id === 'claude-theme-edge'));

  // image wallpaper + toggles off
  const slots2 = { revision: 12346, isOriginal: false, liquidGlass: false, transparentSidebar: false, transparentHeader: false,
    wallpaper: { type: 'image', file: 'left_wallpaper.jpg', version: 1000, position: '32% 46%', darkMaskOpacity: 0 } };
  const fetch2 = () => Promise.resolve({ ok: true, json: () => Promise.resolve(slots2) });
  // run again in a fresh mock
  const head2 = makeEl('head'); head2.isConnected = true;
  const body2 = makeEl('body'); body2.isConnected = true;
  const document2 = { readyState: 'complete', head: head2, body: body2, documentElement: makeEl('html'), createElement: makeEl, addEventListener() {} };
  const window2 = { top: null }; window2.top = window2;
  new Function('window', 'document', 'location', 'fetch', 'setInterval', 'clearInterval', code)(window2, document2, { protocol: 'app:' }, fetch2, () => 1, () => {});
  await sleep(50);
  const style2 = head2.children.find(c => c.id === 'claude-theme-style');
  const css2 = style2 ? style2.textContent : '';
  console.log('  [image+off] css length:', css2.length);
  console.log('   video removed:', !body2.children.some(c => c.id === 'claude-theme-bg-video'));
  console.log('   no glass:', !css2.includes('backdrop-filter:blur(1.5px)'), 'no sidebar transparency rule:', !css2.includes('.dframe-sidebar,.dframe-sidebar .dframe-sidebar-body'));
  console.log('   image bg url:', /background-image:url\("http:\/\/127\.0\.0\.1:8321\/left_wallpaper\.jpg\?v=1000"\)/.test(css2));
  console.log('   position 32% 46%:', css2.includes('background-position:32% 46%'));
  console.log('   mask alpha 0:', css2.includes('rgba(0,0,0,0)'));

  // isOriginal: true -> cleared
  const slots3 = Object.assign({}, slots2, { revision: 12347, isOriginal: true });
  const head3 = makeEl('head'); head3.isConnected = true;
  const body3 = makeEl('body'); body3.isConnected = true;
  const document3 = { readyState: 'complete', head: head3, body: body3, documentElement: makeEl('html'), createElement: makeEl, addEventListener() {} };
  const window3 = { top: null }; window3.top = window3;
  new Function('window', 'document', 'location', 'fetch', 'setInterval', 'clearInterval', code)(window3, document3, { protocol: 'app:' }, () => Promise.resolve({ ok: true, json: () => Promise.resolve(slots3) }), () => 1, () => {});
  await sleep(50);
  const style3 = head3.children.find(c => c.id === 'claude-theme-style');
  console.log('  [isOriginal] css empty:', !style3 || style3.textContent === '', 'no video:', !body3.children.some(c => c.id === 'claude-theme-bg-video'));
}

(async () => {
  const patcher = loadPatcher();
  await testPreloadHook(patcher);
  await testMainHook(patcher);
  console.log('DONE');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
