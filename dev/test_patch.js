// End-to-end test of patcher against a COPY of the real resources (dev/_test_resources).
// Usage: node dev/test_patch.js
const fs = require('fs');
const path = require('path');
const asar = require('../core/asar_io');
const patcher = require('../core/patcher');

const DIR = path.join(__dirname, '_test_resources');
const info = {
  found: true,
  version: '45.7.0',
  resourcesDir: DIR,
  appAsarPath: path.join(DIR, 'app.asar'),
  ionAsarPath: path.join(DIR, 'ion-dist.asar'),
  exePath: path.join(DIR, 'claude.exe')
};

function log(m) { console.log('[log] ' + m); }

const st0 = patcher.status(info);
console.log('before:', JSON.stringify({ main: st0.mainPatched, preload: st0.preloadPatched, csp: st0.cspPatched, i18n: st0.i18nPresent }));

patcher.patchAppAsar(info, log);
const st1 = patcher.status(info);
console.log('after :', JSON.stringify({ main: st1.mainPatched, preload: st1.preloadPatched, csp: st1.cspPatched, i18n: st1.i18nPresent }));

// verify the patched entries parse & contain expected strings
const h = asar.readHeader(info.appAsarPath);
const mainTxt = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(h.header, '.vite/build/index.pre.js'), h.baseOffset).toString('utf8');
const preTxt = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(h.header, '.vite/build/mainView.js'), h.baseOffset).toString('utf8');
const chunkTxt = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(h.header, '.vite/build/index.chunk-m9ccyolj.js'), h.baseOffset).toString('utf8');
console.log('main hook count:', (mainTxt.match(/__CLAUDE_THEME_MAIN_START__/g) || []).length);
console.log('preload hook count:', (preTxt.match(/__CLAUDE_THEME_PRELOAD_START__/g) || []).length);
console.log('csp connect-src:', chunkTxt.includes('"connect-src":["http://127.0.0.1:8321"]'));
console.log('csp media-src:', chunkTxt.includes('"media-src","\'self\'","blob:","http://127.0.0.1:8321"'));
console.log('csp img-src:', chunkTxt.includes('"img-src":["data:","blob:","http://127.0.0.1:8321"]'));

// syntax check of appended hooks
const mStart = preTxt.lastIndexOf('/*__CLAUDE_THEME_PRELOAD_START__*/');
try { new Function(preTxt.slice(mStart)); console.log('preload hook syntax OK'); } catch (e) { console.log('preload hook SYNTAX ERR:', e.message); }
const m2 = mainTxt.lastIndexOf('/*__CLAUDE_THEME_MAIN_START__*/');
try { new Function(mainTxt.slice(m2)); console.log('main hook syntax OK'); } catch (e) { console.log('main hook SYNTAX ERR:', e.message); }

// idempotency: patch again
patcher.patchAppAsar(info, log);
const h2 = asar.readHeader(info.appAsarPath);
const mainTxt2 = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(h2.header, '.vite/build/index.pre.js'), h2.baseOffset).toString('utf8');
const preTxt2 = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(h2.header, '.vite/build/mainView.js'), h2.baseOffset).toString('utf8');
console.log('idempotent main:', (mainTxt2.match(/__CLAUDE_THEME_MAIN_START__/g) || []).length === 1, 'preload:', (preTxt2.match(/__CLAUDE_THEME_PRELOAD_START__/g) || []).length === 1);
