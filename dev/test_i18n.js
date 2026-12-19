// Full flow test on the copy: patchAppAsar -> patchIonForI18n -> status -> idempotent re-run
const fs = require('fs');
const path = require('path');
const asar = require('../core/asar_io');
const patcher = require('../core/patcher');

const DIR = path.join(__dirname, '_test_resources');
const ASSETS = path.join(__dirname, '..', 'assets', 'zh-CN');
const info = {
  found: true,
  version: '45.7.0',
  resourcesDir: DIR,
  appAsarPath: path.join(DIR, 'app.asar'),
  ionAsarPath: path.join(DIR, 'ion-dist.asar'),
  exePath: path.join(DIR, 'claude.exe')
};
const log = m => console.log('  [log] ' + m);

console.log('1) patchAppAsar');
patcher.patchAppAsar(info, log);
console.log('2) patchIonForI18n');
const r1 = patcher.patchIonForI18n(info, ASSETS, log);
console.log('   changed entries:', r1.changed.length);
const st = patcher.status(info);
console.log('3) status:', JSON.stringify({ main: st.mainPatched, preload: st.preloadPatched, csp: st.cspPatched, i18n: st.i18nPresent }));

// inspect ion-dist
const h = asar.readHeader(info.ionAsarPath);
const idx = asar.readEntryBuffer(info.ionAsarPath, asar.getEntry(h.header, 'index.html'), h.baseOffset).toString('utf8');
const fsHtml = asar.readEntryBuffer(info.ionAsarPath, asar.getEntry(h.header, 'frame-shell.html'), h.baseOffset).toString('utf8');
console.log('index.html zh-CN catalog:', /data-i18n-catalogs="[^"]*zh-CN:/.test(idx));
console.log('frame-shell shipped zh-CN:', /data-shipped="[^"]*zh-CN/.test(fsHtml), 'catalogs:', /data-catalogs="[^"]*zh-CN:/.test(fsHtml));
console.log('i18n/zh-CN.json exists:', !!asar.getEntry(h.header, 'i18n/zh-CN.json'), 'size', (asar.getEntry(h.header, 'i18n/zh-CN.json') || {}).size);
console.log('i18n/dynamic/zh-CN.json exists:', !!asar.getEntry(h.header, 'i18n/dynamic/zh-CN.json'));
console.log('i18n/frame-shell/zh-CN.json exists:', !!asar.getEntry(h.header, 'i18n/frame-shell/zh-CN.json'));

// idempotent
console.log('4) idempotent patchIonForI18n');
const r2 = patcher.patchIonForI18n(info, ASSETS, log);
console.log('   changed entries on 2nd run:', r2.changed.length);

// zh json valid?
const zhBuf = asar.readEntryBuffer(info.ionAsarPath, asar.getEntry(h.header, 'i18n/zh-CN.json'), h.baseOffset);
try { const j = JSON.parse(zhBuf.toString('utf8')); console.log('zh-CN.json valid JSON, keys:', Object.keys(j).length); } catch (e) { console.log('zh-CN.json INVALID:', e.message); }

// 5) app.asar desktop-shell i18n: resources/i18n/zh-CN.json + locale map zh -> zh-CN
console.log('5) patchAppForI18n (enable)');
console.log('   before:', patcher.isAppI18nPresent(info.appAsarPath), patcher.isMainLocalePatched(info.appAsarPath));
patcher.patchAppForI18n(info, ASSETS, true, log);
console.log('   after :', patcher.isAppI18nPresent(info.appAsarPath), patcher.isMainLocalePatched(info.appAsarPath));
const ha = asar.readHeader(info.appAsarPath);
const desk = asar.readEntryBuffer(info.appAsarPath, asar.getEntry(ha.header, 'resources/i18n/zh-CN.json'), ha.baseOffset).toString('utf8');
try { console.log('   desktop-shell zh-CN.json keys:', Object.keys(JSON.parse(desk)).length); } catch (e) { console.log('   desktop-shell zh-CN.json INVALID:', e.message); }
const bld = ha.header.files['.vite'].files.build.files;
const chunk = asar.readEntryBuffer(info.appAsarPath, bld['index.chunk-m9ccyolj.js'], ha.baseOffset).toString('utf8');
console.log('   locale map has zh:', chunk.includes('"zh":"zh-CN"'), '| theme hooks intact:', patcher.isMainPatched(info.appAsarPath) && patcher.isPreloadPatched(info.appAsarPath) && patcher.isCspPatched(info.appAsarPath));
console.log('6) patchAppForI18n (disable)');
patcher.patchAppForI18n(info, ASSETS, false, log);
const ha2 = asar.readHeader(info.appAsarPath);
const bld2 = ha2.header.files['.vite'].files.build.files;
const chunk2 = asar.readEntryBuffer(info.appAsarPath, bld2['index.chunk-m9ccyolj.js'], ha2.baseOffset).toString('utf8');
console.log('   after disable:', patcher.isAppI18nPresent(info.appAsarPath), patcher.isMainLocalePatched(info.appAsarPath), '| locale map zh removed:', !chunk2.includes('"zh":"zh-CN"'));
console.log('   theme hooks intact:', patcher.isMainPatched(info.appAsarPath) && patcher.isPreloadPatched(info.appAsarPath) && patcher.isCspPatched(info.appAsarPath));
// re-enable to leave the copy in fully-localized state
patcher.patchAppForI18n(info, ASSETS, true, log);
