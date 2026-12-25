/**
 * Claude Desktop patcher: backup, fuse patch, asar injection, restore, uninstall.
 *
 * Layout (Claude Desktop 19.x, MSIX under WindowsApps):
 *   app/resources/app.asar       main process bundle  (.vite/build/*)
 *   app/resources/ion-dist.asar  renderer bundle (i18n, assets, index.html)
 *   app/claude.exe               Electron binary (integrity fuse)
 *
 * What claude-theme changes:
 *   claude.exe         : Electron fuse "EnableEmbeddedAsarIntegrityValidation" 1 -> 0
 *   app.asar           : .vite/build/index.pre.js   (main-process hook: starts local media server)
 *                        .vite/build/mainView.js    (renderer preload hook: wallpaper + glass CSS)
 *                        .vite/build/index.chunk-*.js (CSP: allow http://127.0.0.1:8321)
 *   ion-dist.asar      : zh-CN language pack (optional, toggled by user)
 */
const fs = require('./raw_fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const paths = require('./paths');
const asar = require('./asar_io');

const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const FUSE_OFFSET = 32 + 2 + 4; // sentinel(32) + version(1) + length(1) + fuse index 4

const MARKER_MAIN_START = '/*__CLAUDE_THEME_MAIN_START__*/';
const MARKER_MAIN_END = '/*__CLAUDE_THEME_MAIN_END__*/';
const MARKER_PRELOAD_START = '/*__CLAUDE_THEME_PRELOAD_START__*/';
const MARKER_PRELOAD_END = '/*__CLAUDE_THEME_PRELOAD_END__*/';

const MEDIA_SERVER = 'http://127.0.0.1:8321';
const MEDIA_PORT = 8321;

function grantWriteAccess(targetPath) {
  if (process.platform !== 'win32' || !fs.existsSync(targetPath)) return;
  try {
    execFileSync('takeown.exe', ['/f', targetPath, '/a'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
  } catch (_) {}
  try {
    const identity = process.env.USERNAME || '';
    execFileSync('icacls.exe', [targetPath, '/grant', `${identity}:(F)`, '/c'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
  } catch (_) {}
}

/**
 * 临时文件的存放位置：不能放在 WindowsApps 目录里——标准 UAC 环境下即使文件已接管，
 * 在该受保护目录中新建文件仍会被拒绝（EPERM ...xxx.asar.new）。放到系统临时目录，
 * 最后覆盖回已接管的原文件（覆盖已存在文件不需要在目标目录创建新文件的权限）。
 */
function tempPathFor(originalPath, suffix) {
  if (process.platform !== 'win32') return originalPath + suffix;
  const base = process.env.CLAUDE_THEME_TMP || require('os').tmpdir();
  const safe = originalPath.replace(/[\\/:*?"<>|]/g, '_');
  return path.join(base, 'claude-theme-' + path.basename(originalPath) + '-' + safe.length.toString(36) + suffix);
}

/** Files under WindowsApps are owned by SYSTEM; only an elevated process can take ownership. */
function isElevated() {
  if (process.platform !== 'win32') return true;
  try {
    execFileSync('net.exe', ['session'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    return true;
  } catch (_) { return false; }
}

function assertWritable(targetPath, what) {
  if (process.platform !== 'win32') return;
  if (isElevated()) return;
  let err = null;
  try {
    const fd = fs.openSync(targetPath, 'r+');
    fs.closeSync(fd);
  } catch (e) { err = e; }
  // EBUSY 只是文件正被 Claude 占用（调用方会在退出 Claude 后重试），不是权限问题
  if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
    throw new Error('没有写入权限，无法修改 ' + what + '。Claude 安装在受系统保护的目录里，' +
      (process.versions.electron ? '请关闭 Claude Theme 后，右键 Claude Theme.exe，选择“以管理员身份运行”，再重试。' : '请以管理员身份运行后重试。'));
  }
}

// ---------------------------------------------------------------------------
// Electron fuse
// ---------------------------------------------------------------------------

function getFuseState(exePath) {
  try {
    const fd = fs.openSync(exePath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      const buf = Buffer.alloc(Math.min(stat.size, 400 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const idx = buf.indexOf(FUSE_SENTINEL);
      if (idx < 0) return { found: false };
      const off = idx + FUSE_OFFSET;
      return { found: true, offset: off, value: String.fromCharCode(buf[off]) };
    } finally { fs.closeSync(fd); }
  } catch (e) {
    return { found: false, error: e.message };
  }
}

function patchFuse(exePath) {
  const state = getFuseState(exePath);
  if (!state.found) return { result: 'notfound' };
  if (state.value === '0') return { result: 'already' };
  if (state.value !== '1') return { result: 'unexpected:' + state.value };
  const fd = fs.openSync(exePath, 'r+');
  try {
    fs.writeSync(fd, Buffer.from('0'), 0, 1, state.offset);
  } finally { fs.closeSync(fd); }
  return { result: 'patched' };
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

function getBackupDir(version) {
  return paths.getVersionBackupDir(version);
}

function getPristineDir(version) {
  return path.join(getBackupDir(version), 'pristine');
}

function getPreThemeDir(version) {
  return path.join(getBackupDir(version), 'pre-theme');
}

function findPristineSource() {
  const candidates = [];
  if (process.env.CLAUDE_THEME_PRISTINE_BACKUP) candidates.push(process.env.CLAUDE_THEME_PRISTINE_BACKUP);
  const local = process.env.LOCALAPPDATA || '';
  if (local) candidates.push(path.join(local, 'Temp', 'claude-zh-cn-backup'));
  candidates.push('D:\\720721\\Claude-zh-backup');
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'app.asar.orig')) && fs.existsSync(path.join(dir, 'ion-dist.asar.orig'))) {
        return dir;
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Claude 更新后 Electron 版本号往往不变（19.39161.1 → 19.39161.4 都是 45.7.0），备份目录却按它命名。
 * 这时现有备份属于旧版本：既不能当作当前版本的快照，更不能被还原到新安装里。
 * 安装文件与两份备份都不一致、且不含我们的补丁时，视为已更新，把旧目录改名归档后重新备份。
 */
function archiveStaleBackups(info, log = () => {}) {
  const preMain = path.join(getPreThemeDir(info.version), 'app.asar.orig');
  if (!fs.existsSync(preMain)) return false;
  const cur = fingerprint(info.appAsarPath);
  if (!cur) return false;
  const same = (p) => {
    try {
      const fp = fingerprint(p);
      return !!fp && fp.size === cur.size && fp.head.equals(cur.head);
    } catch (_) { return false; }
  };
  if (same(preMain) || same(path.join(getPristineDir(info.version), 'app.asar.orig'))) return false;
  if (isMainPatched(info.appAsarPath) || isPreloadPatched(info.appAsarPath)) return false;
  const dir = getBackupDir(info.version);
  const archive = dir + '-old-' + new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  fs.renameSync(dir, archive);
  log('Claude 已更新，旧版本备份已归档: ' + archive);
  return true;
}

// Size plus the first bytes tell two builds apart without hashing ~150 MB; the asar
// header (a JSON file list) sits at the start and differs whenever the build does.
const FILE_COMPARE_BYTES = 4096;

function fingerprint(p) {
  const fd = fs.openSync(p, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const b = Buffer.alloc(FILE_COMPARE_BYTES);
    const r = fs.readSync(fd, b, 0, FILE_COMPARE_BYTES, 0);
    return { size, head: b.subarray(0, r) };
  } finally { fs.closeSync(fd); }
}

/**
 * Ensure backups exist.
 *   pristine/  : untouched official files (from a known pristine source if found)
 *   pre-theme/ : files exactly as they were before claude-theme first touched them
 */
function ensureBackups(info, log = () => {}) {
  archiveStaleBackups(info, log);
  const pristineDir = getPristineDir(info.version);
  const preThemeDir = getPreThemeDir(info.version);
  fs.mkdirSync(pristineDir, { recursive: true });
  fs.mkdirSync(preThemeDir, { recursive: true });

  const files = [
    { src: info.exePath, name: 'claude.exe.orig' },
    { src: info.appAsarPath, name: 'app.asar.orig' },
    { src: info.ionAsarPath, name: 'ion-dist.asar.orig' }
  ];

  // pristine
  const pristineSrc = findPristineSource();
  // An unpatched installed file is the best evidence of what the official build looks like.
  // An external pristine source may belong to an older Claude build, so it is only used when
  // the installed file already carries our hooks (or another tool's changes).
  const installedIsClean = !isMainPatched(info.appAsarPath) && !isPreloadPatched(info.appAsarPath) && !isCspPatched(info.appAsarPath) && !isI18nPresent(info.ionAsarPath);
  for (const f of files) {
    const dst = path.join(pristineDir, f.name);
    if (fs.existsSync(dst)) continue;
    const fromPristine = !installedIsClean && pristineSrc && fs.existsSync(path.join(pristineSrc, f.name));
    const src = fromPristine ? path.join(pristineSrc, f.name) : f.src;
    fs.copyFileSync(src, dst);
    log(`pristine backup: ${f.name} <- ${src}`);
  }
  try { fs.writeFileSync(path.join(pristineDir, 'version.txt'), info.version + '\n', 'utf8'); } catch (_) {}

  // pre-theme snapshot (only if not already patched by us)
  const preMain = path.join(preThemeDir, 'app.asar.orig');
  if (!fs.existsSync(preMain)) {
    for (const f of files) {
      const dst = path.join(preThemeDir, f.name);
      if (!fs.existsSync(dst)) fs.copyFileSync(f.src, dst);
    }
    try { fs.writeFileSync(path.join(preThemeDir, 'version.txt'), info.version + '\n', 'utf8'); } catch (_) {}
    log('pre-theme snapshot created');
  }

  return { pristineDir, preThemeDir };
}

function restoreFromDir(dir, info, log = () => {}) {
  const map = [
    ['claude.exe.orig', info.exePath],
    ['app.asar.orig', info.appAsarPath],
    ['ion-dist.asar.orig', info.ionAsarPath]
  ];
  let n = 0;
  for (const [name, target] of map) {
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) continue;
    grantWriteAccess(target);
    fs.copyFileSync(src, target);
    n++;
    log('restored ' + target);
  }
  return n;
}

/** Undo claude-theme changes: back to the state before claude-theme was installed. */
function restoreTheme(info, log = () => {}) {
  return restoreFromDir(getPreThemeDir(info.version), info, log);
}

/** Full uninstall: restore official pristine files. */
function restorePristine(info, log = () => {}) {
  return restoreFromDir(getPristineDir(info.version), info, log);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function readEntryText(archivePath, relPath) {
  const h = asar.readHeader(archivePath);
  const e = asar.getEntry(h.header, relPath);
  if (!e || e.files) return null;
  return asar.readEntryBuffer(archivePath, e, h.baseOffset).toString('utf8');
}

function isMainPatched(appAsarPath) {
  try {
    const s = readEntryText(appAsarPath, '.vite/build/index.pre.js');
    return !!s && s.includes(MARKER_MAIN_START);
  } catch (_) { return false; }
}

function isPreloadPatched(appAsarPath) {
  try {
    const s = readEntryText(appAsarPath, '.vite/build/mainView.js');
    return !!s && s.includes(MARKER_PRELOAD_START);
  } catch (_) { return false; }
}

function isCspPatched(appAsarPath) {
  try {
    const h = asar.readHeader(appAsarPath);
    const bld = h.header.files['.vite'] && h.header.files['.vite'].files.build.files;
    for (const name of Object.keys(bld)) {
      if (!name.endsWith('.js') || name.length > 60) continue;
      const e = bld[name];
      if (!e.size || e.size > 12000000) continue;
      const s = asar.readEntryBuffer(appAsarPath, e, h.baseOffset).toString('utf8');
      if (s.includes('"connect-src":[]') || s.includes('"connect-src":["' + MEDIA_SERVER + '"]')) return s.includes(MEDIA_SERVER);
    }
    return false;
  } catch (_) { return false; }
}

function isI18nPresent(ionAsarPath) {
  try {
    const h = asar.readHeader(ionAsarPath);
    return !!(h.header.files.i18n && h.header.files.i18n.files && h.header.files.i18n.files['zh-CN.json']);
  } catch (_) { return false; }
}

// ---------------------------------------------------------------------------
// Main-process hook (appended to .vite/build/index.pre.js)
// ---------------------------------------------------------------------------

function buildMainHook() {
  const cfg = JSON.stringify({
    themeHome: paths.THEME_HOME,
    wallpapersDir: paths.WALLPAPERS_DIR,
    slotsConfigPath: paths.SLOTS_CONFIG_PATH,
    port: MEDIA_PORT
  });
  return `
${MARKER_MAIN_START}
;(function(){
  try {
    if (typeof process === 'undefined' || process.type === 'renderer') return;
    if (globalThis.__claudeThemeMainHooked) return;
    globalThis.__claudeThemeMainHooked = true;
    var _cfg = ${cfg};
    var _fs = require('fs');
    var _path = require('path');
    var _http = require('http');
    var _server = null;
    function _startMediaServer() {
      try {
        if (_server) return;
        var dir = _cfg.wallpapersDir;
        if (!_fs.existsSync(dir)) return;
        _server = _http.createServer(function(req, res) {
          try {
            var u = new URL(req.url, 'http://127.0.0.1');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Headers', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
            if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
            if (u.pathname === '/health') { res.writeHead(200, {'Content-Type':'text/plain'}); res.end('OK'); return; }
            if (u.pathname === '/api/slots' || u.pathname === '/slots_config.json') {
              var raw = '{}';
              try { if (_fs.existsSync(_cfg.slotsConfigPath)) raw = _fs.readFileSync(_cfg.slotsConfigPath, 'utf8'); } catch (_) {}
              res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':Buffer.byteLength(raw,'utf8')});
              res.end(raw);
              return;
            }
            var name = decodeURIComponent(u.pathname).replace(/^\\/+/, '');
            if (!name || name.indexOf('..') !== -1) { res.writeHead(400); res.end(); return; }
            var fp = _path.join(dir, _path.basename(name));
            if (!_fs.existsSync(fp) || !_fs.statSync(fp).isFile()) { res.writeHead(404); res.end(); return; }
            var ext = _path.extname(fp).toLowerCase();
            var mime = { '.mp4':'video/mp4','.webm':'video/webm','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml' }[ext] || 'application/octet-stream';
            var stat = _fs.statSync(fp);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Type', mime);
            res.setHeader('Cache-Control', 'no-cache');
            if (req.method === 'HEAD') { res.writeHead(200, {'Content-Length': stat.size}); res.end(); return; }
            var range = req.headers.range;
            if (range) {
              var m = /bytes=(\\d*)-(\\d*)/.exec(range) || [];
              var start = m[1] ? parseInt(m[1], 10) : 0;
              var end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
              if (isNaN(start) || start < 0) start = 0;
              if (isNaN(end) || end >= stat.size) end = stat.size - 1;
              if (start > end) { res.writeHead(416, {'Content-Range':'bytes */' + stat.size}); res.end(); return; }
              res.writeHead(206, {'Content-Range':'bytes ' + start + '-' + end + '/' + stat.size, 'Content-Length': end - start + 1});
              _fs.createReadStream(fp, {start:start, end:end}).pipe(res);
            } else {
              res.writeHead(200, {'Content-Length': stat.size});
              _fs.createReadStream(fp).pipe(res);
            }
          } catch (e) { try { res.writeHead(500); res.end(); } catch (_) {} }
        });
        _server.on('error', function(){});
        _server.listen(_cfg.port, '127.0.0.1');
        var _el = require('electron');
        if (_el && _el.app && _el.app.on) {
          _el.app.on('will-quit', function(){ try { if (_server) { _server.close(); _server = null; } } catch (_) {} });
        }
      } catch (e) {}
    }
    _startMediaServer();
  } catch (e) {}
})();
${MARKER_MAIN_END}
`;
}

// ---------------------------------------------------------------------------
// Renderer preload hook (appended to .vite/build/mainView.js)
// Runs in the sandboxed preload: only browser APIs are available.
// ---------------------------------------------------------------------------

function buildPreloadHook() {
  const cfg = JSON.stringify({
    serverUrl: MEDIA_SERVER,
    themeHome: paths.THEME_HOME,
    wallpapersDir: paths.WALLPAPERS_DIR,
    configPath: paths.CONFIG_PATH
  });
  return `
${MARKER_PRELOAD_START}
;(function(){
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__claudeThemePreloadLoaded) return;
    try { if (location.protocol !== 'app:') return; } catch (e) { return; }
    window.__claudeThemePreloadLoaded = true;
    var _cfg = ${cfg};
    var _NL = String.fromCharCode(10);
    var _state = { config: null, styleEl: null, videoEl: null, maskEl: null, edgeEl: null, avatar: null, timer: null, lastRev: null };

    function _isMainDoc() { try { return window.top === window; } catch (e) { return false; } }

    function _fetchJson(url) {
      return fetch(url, { cache: 'no-store' }).then(function(r){ return r.ok ? r.json() : null; }).catch(function(){ return null; });
    }

    function _ensureStyle() {
      if (_state.styleEl && _state.styleEl.isConnected) return _state.styleEl;
      var el = document.createElement('style');
      el.id = 'claude-theme-style';
      el.textContent = '';
      (document.head || document.documentElement).appendChild(el);
      _state.styleEl = el;
      return el;
    }

    function _removeVideo() {
      if (_state.videoEl) {
        try { _state.videoEl.pause(); _state.videoEl.removeAttribute('src'); _state.videoEl.load(); _state.videoEl.remove(); } catch (e) {}
        _state.videoEl = null;
      }
    }

    function _ensureMask() {
      if (!document.body) return null;
      var m = _state.maskEl;
      if (!m || !m.isConnected) {
        m = document.createElement('div');
        m.id = 'claude-theme-mask';
        _state.maskEl = m;
      }
      // keep the mask after the video element in DOM order so it paints on top
      document.body.appendChild(m);
      return m;
    }

    function _removeMask() {
      if (_state.maskEl) { try { _state.maskEl.remove(); } catch (e) {} _state.maskEl = null; }
    }

    function _ensureEdge() {
      if (_state.edgeEl && _state.edgeEl.isConnected) return;
      var el = document.createElement('div');
      el.id = 'claude-theme-edge';
      el.setAttribute('aria-hidden', 'true');
      (document.body || document.documentElement).appendChild(el);
      _state.edgeEl = el;
    }

    function _removeEdge() {
      if (_state.edgeEl) { try { _state.edgeEl.remove(); } catch (e) {} _state.edgeEl = null; }
    }

    function _mountVideo(wp) {
      var src = _cfg.serverUrl + '/' + encodeURIComponent(wp.file) + (wp.version ? '?v=' + wp.version : '');
      if (_state.videoEl && _state.videoEl.dataset.src === src && _state.videoEl.isConnected) {
        if (_state.videoEl.paused) { try { _state.videoEl.play().catch(function(){}); } catch (e) {} }
        return;
      }
      _removeVideo();
      if (!document.body) return;
      var v = document.createElement('video');
      v.id = 'claude-theme-bg-video';
      v.muted = true; v.defaultMuted = true; v.autoplay = true; v.loop = true; v.playsInline = true;
      v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('autoplay', ''); v.setAttribute('loop', '');
      v.preload = 'auto';
      v.disablePictureInPicture = true;
      v.disableRemotePlayback = true;
      v.dataset.src = src;
      v.style.opacity = '0';
      v.style.transition = 'opacity .3s ease';
      if (wp.poster) v.poster = _cfg.serverUrl + '/' + encodeURIComponent(wp.poster) + (wp.version ? '?v=' + wp.version : '');
      v.src = src;
      document.body.appendChild(v);
      _state.videoEl = v;
      var show = function(){ try { v.style.opacity = '1'; } catch (e) {} };
      v.addEventListener('loadeddata', show, { once: true });
      v.addEventListener('playing', show, { once: true });
      var p = v.play();
      if (p && p.catch) p.catch(function(){});
    }

    function _buildCss(cfg) {
      var wp = cfg.wallpaper || {};
      var lines = [];
      var alpha = (wp.darkMaskOpacity == null ? 35 : wp.darkMaskOpacity) / 100;
      var pos = wp.position || '50% 50%';
      var base = _cfg.serverUrl + '/';
      var ver = wp.version ? '?v=' + wp.version : '';
      var fileUrl = base + encodeURIComponent(wp.file) + ver;
      var posterUrl = wp.poster ? base + encodeURIComponent(wp.poster) + ver : '';
      var bgUrl = (wp.type === 'video') ? posterUrl : fileUrl;

      // --- wallpaper layer + mask + video ---
      if (bgUrl) {
        lines.push('html::before{content:"" !important;position:fixed !important;inset:0 !important;z-index:0 !important;pointer-events:none !important;background-image:url("' + bgUrl + '") !important;background-position:' + pos + ' !important;background-size:cover !important;background-repeat:no-repeat !important;transform:translateZ(0);}');
      } else {
        lines.push('html::before{content:none !important;}');
      }
      lines.push('#claude-theme-mask{position:fixed !important;inset:0 !important;z-index:0 !important;pointer-events:none !important;background:rgba(0,0,0,' + alpha + ') !important;}');
      lines.push('#claude-theme-bg-video{position:fixed !important;inset:0 !important;width:100vw !important;height:100vh !important;max-width:none !important;max-height:none !important;object-fit:cover !important;object-position:' + pos + ' !important;z-index:0 !important;pointer-events:none !important;transform:translateZ(0);backface-visibility:hidden;contain:strict;}');
      lines.push('#claude-theme-edge{position:fixed !important;inset:0 !important;z-index:2147483000 !important;pointer-events:none !important;box-shadow:inset 0 0 0 1px rgba(255,255,255,.06),inset 0 1px 0 0 rgba(255,255,255,.08) !important;}');
      lines.push('#root,#portal-root{position:relative !important;z-index:1 !important;}');

      // --- transparent app chrome ---
      lines.push('html,body,body.bg-surface-1,.cds-root{background:transparent !important;background-color:transparent !important;}');
      lines.push('html{--cds-page-bg:transparent !important;--cds-surface-0:transparent !important;--cds-surface-1:transparent !important;--cds-surface-2:rgba(30,30,34,.55) !important;--cds-surface-3:rgba(30,30,34,.55) !important;--cds-ground:transparent !important;--cds-scroll-fade-strip-color:transparent !important;--df-bg-page:transparent !important;--df-sidebar-bg:transparent !important;--df-web-sidebar-bg:transparent !important;--tile-shell-ground:transparent !important;--tile-page-ground:transparent !important;--strip-end-ground:transparent !important;--epitaxy-transcript-surface:transparent !important;}');
      // Claude's own palette blocks set --cds-surface-* on .cds-root[data-mode=dark] / [data-mode=system] with
      // higher specificity than html{...}; override them explicitly so the page ground really is transparent.
      lines.push('.cds-root[data-mode=dark],.cds-root[data-mode=system],.cds-root:not([data-mode]),[data-mode=dark] .cds-root,[data-mode=system] .cds-root{--cds-page-bg:transparent !important;--cds-surface-0:transparent !important;--cds-surface-1:transparent !important;--cds-surface-sidebar:transparent !important;--cds-scroll-fade-strip-color:transparent !important;--cds-ground:transparent !important;}');
      lines.push('@media (prefers-color-scheme:light){.cds-root[data-mode=system],[data-mode=system] .cds-root{--cds-page-bg:transparent !important;--cds-surface-0:transparent !important;--cds-surface-1:transparent !important;--cds-surface-sidebar:transparent !important;--cds-scroll-fade-strip-color:transparent !important;--cds-ground:transparent !important;}}');
      lines.push('.dframe-root{--df-bg-page:transparent !important;--df-sidebar-bg:transparent !important;--df-web-sidebar-bg:transparent !important;--tile-shell-ground:transparent !important;--tile-page-ground:transparent !important;--strip-end-ground:transparent !important;--epitaxy-transcript-surface:transparent !important;--cds-scroll-fade-strip-color:transparent !important;--cds-ground:transparent !important;}');
      lines.push('html[data-mode=dark] .dframe-root,[data-mode=dark] .dframe-root{--df-bg-page:transparent !important;--df-sidebar-bg:transparent !important;--df-web-sidebar-bg:transparent !important;--tile-shell-ground:transparent !important;--tile-page-ground:transparent !important;--epitaxy-transcript-surface:transparent !important;}');
      lines.push('html[data-sidebar-vibrancy] .dframe-root[data-variant=web]:not([data-collapsed]) .dframe-sidebar{background-color:transparent !important;background-image:none !important;--df-sidebar-tint-mixed:transparent !important;}');
      lines.push([
        '.dframe-root', '.dframe-content', '.dframe-content-inner', '.dframe-pane', '.dframe-pane-host',
        '.epitaxy-root', '.epitaxy-chat-panel', '[data-epitaxy-transcript-region]', '[data-claude-chat-column]',
        '[data-tiles-viewport]', '[data-tiles-viewport] .tiles-shell', '[data-pane-root]', '[data-pane-strip]', '[data-pane-strip-ground]',
        '.epitaxy-own-scroll-layer', '.own-scroll-layer', '.own-scroll-layer-in-host', '.epitaxy-scroll-clamp',
        '.dframe-pane-col:not([data-col="0"]):before', '[data-autoscroll-container]', '[data-testid="chat-column-body"]',
        '[data-cds-panel-body]', '[data-chat-input-container]', '.cds-composer-bleed-box', '[data-cds="ChatComposer"]',
        '[data-cds=Toolbar]>[data-cds-part=toolbar-ground]', '[data-cds-part="page-header-ground"]', '.epitaxy-titlebar',
        '.dframe-chrome-bar', '.dframe-chrome-title-slot', '.dframe-header', '.bg-page', '.bg-surface-0', '.bg-surface-1',
        '.bg-ground', '[data-boot-surface]', '.window-root'
      ].join(',') + '{background:transparent !important;background-color:transparent !important;background-image:none !important;box-shadow:none !important;}');
      lines.push('[data-tiles-viewport] .tiles-shell{border-color:rgba(255,255,255,.08) !important;}');
      lines.push('.scroll-fade-strip-top,.scroll-fade-strip-bottom,[data-transcript-fade-strip],[data-scroll-fade]{background:none !important;background-image:none !important;}');
      lines.push('#static-composer:not([hidden]):before{background:transparent !important;}');
      lines.push('html[data-starts-covered] body:after{background:transparent !important;}');
      lines.push('#boot-placeholder-drag-strip,[data-page-loading]{background:transparent !important;}');
      lines.push('.dframe-sidebar .dframe-sidebar-body,.dframe-sidebar .dframe-nav-scroll,.dframe-sidebar .df-top-row,.dframe-sidebar .df-titlebar,.dframe-sidebar .df-bottom-tray{background-color:transparent !important;background-image:none !important;}');
      lines.push('.dframe-sidebar-edge-hint{background-color:rgba(30,30,34,.6) !important;}');

      // --- sidebar ---
      if (cfg.transparentSidebar !== false) {
        lines.push('.dframe-sidebar,.dframe-sidebar .dframe-sidebar-body,.dframe-sidebar .dframe-nav-scroll,.dframe-sidebar .df-top-row,.dframe-sidebar .df-titlebar,.dframe-sidebar .df-bottom-tray{background-color:transparent !important;background-image:none !important;}');
        lines.push('.df-section-lifted:before{background:transparent !important;}');
        lines.push('.dframe-sidebar{border-inline-end:1px solid rgba(255,255,255,.08) !important;box-shadow:none !important;}');
      }

      // --- header / titlebar ---
      if (cfg.transparentHeader !== false) {
        lines.push('.epitaxy-titlebar,.epitaxy-titlebar [data-cds-part="toolbar-ground"],[data-cds-part="page-header-ground"],.dframe-chrome-bar,.dframe-chrome-title-slot,.dframe-header,[data-cds=Toolbar]>[data-cds-part=toolbar-ground]{background:transparent !important;background-color:transparent !important;background-image:none !important;box-shadow:none !important;}');
        lines.push('.epitaxy-titlebar{border-bottom:1px solid rgba(255,255,255,.08) !important;}');
      }

      // --- liquid glass composer ---
      if (cfg.liquidGlass !== false) {
        lines.push('[data-cds-part="composer-card"]{background:linear-gradient(135deg,rgba(255,255,255,.16) 0%,rgba(255,255,255,.02) 40%,rgba(255,255,255,.06) 100%) !important;background-color:transparent !important;backdrop-filter:blur(1.5px) !important;-webkit-backdrop-filter:blur(1.5px) !important;border:1px solid rgba(255,255,255,.35) !important;border-radius:20px !important;box-shadow:inset 0 2px 2px 0 rgba(255,255,255,.70),inset 0 -1.5px 1.5px 0 rgba(255,255,255,.18),0 10px 35px 0 rgba(0,0,0,.35) !important;}');
        lines.push('[data-cds-part="composer-card"]:focus-within{box-shadow:inset 0 2px 2px 0 rgba(255,255,255,.78),inset 0 -1.5px 1.5px 0 rgba(255,255,255,.22),0 10px 40px 0 rgba(0,0,0,.42) !important;}');
        lines.push('[data-cds-part="composer-card"] [data-cds-part="actions-trailing"] button,[data-cds-part="composer-card"] [data-cds-part="send-slot"] button,.cds-composer-trailing button,.cds-composer-leading button{background:rgba(255,255,255,.09) !important;background-color:rgba(255,255,255,.09) !important;border:1px solid rgba(255,255,255,.28) !important;box-shadow:inset 0 1px 1px rgba(255,255,255,.45),0 2px 6px rgba(0,0,0,.2) !important;color:#fff !important;transition:all .2s cubic-bezier(.16,1,.3,1) !important;}');
        lines.push('[data-cds-part="composer-card"] [data-cds-part="actions-trailing"] button:hover,[data-cds-part="composer-card"] [data-cds-part="send-slot"] button:hover,.cds-composer-trailing button:hover,.cds-composer-leading button:hover{background:rgba(255,255,255,.22) !important;border-color:rgba(255,255,255,.55) !important;box-shadow:inset 0 1px 1.5px rgba(255,255,255,.7),0 4px 14px rgba(0,0,0,.3) !important;color:#fff !important;}');
        lines.push('[data-cds="ChatComposerEditor"],[data-cds="ChatComposerEditor"] .ProseMirror,[data-testid="chat-input"],.cds-composer-text .ProseMirror{color:#fff !important;text-shadow:0 1px 4px rgba(0,0,0,.8),0 0 10px rgba(0,0,0,.6) !important;}');
        lines.push('[data-composer-placeholder],[aria-placeholder]:before,[data-cds="ChatComposerEditor"] p.is-editor-empty:first-child:before{color:rgba(255,255,255,.72) !important;text-shadow:0 1px 4px rgba(0,0,0,.7) !important;}');
        lines.push('[data-cds="ChatComposerChin"]{color:#fff !important;text-shadow:0 1px 3px rgba(0,0,0,.7) !important;}');
      }

      // --- edge details: slim translucent scrollbars ---
      lines.push('::-webkit-scrollbar{width:10px !important;height:10px !important;}');
      lines.push('::-webkit-scrollbar-track{background:transparent !important;}');
      lines.push('::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18) !important;border-radius:8px !important;border:2px solid transparent !important;background-clip:content-box !important;}');
      lines.push('::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.32) !important;background-clip:content-box !important;}');
      lines.push('::-webkit-scrollbar-corner{background:transparent !important;}');

      // --- floating surfaces (popovers, menus, dialogs): the broad transparency above also hits
      //     these because they reuse surface classes; give them back an opaque glass base so they
      //     stay readable over the wallpaper ---
      var popSels = [
        '[data-cds="Popover"]', '[data-cds=Popover]', '[data-cds="Dialog"]', '[data-cds=Dialog]',
        '.frame-permission-confirm', '[role=menu]', '[role=listbox]', '[role=dialog]'
      ].join(',');
      lines.push(popSels + '{background:rgba(24,26,33,.86) !important;background-color:rgba(24,26,33,.86) !important;backdrop-filter:blur(22px) saturate(1.4) !important;-webkit-backdrop-filter:blur(22px) saturate(1.4) !important;border:1px solid rgba(255,255,255,.14) !important;border-radius:14px !important;box-shadow:0 18px 50px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.08) !important;color:#fff !important;}');
      // inner ground layers of popovers must stay transparent so the glass base shows through
      lines.push(popSels + ' .bg-surface-0,' + popSels + ' .bg-surface-1,' + popSels + ' .bg-ground{background:transparent !important;background-color:transparent !important;box-shadow:none !important;}');
      lines.push(popSels + ' *{text-shadow:none !important;}');
      return lines.join(_NL);
    }

    function _clear() {
      _applyAvatar(null);
      var style = _ensureStyle();
      style.textContent = '';
      _removeVideo();
      _removeMask();
      _removeEdge();
    }

    function _apply(cfg) {
      if (!cfg) return;
      _state.config = cfg;
      _state.lastRev = cfg.revision;
      _applyAvatar(cfg);
      var wp = cfg.wallpaper;
      if (cfg.isOriginal || !wp || wp.type === 'none' || !wp.file) { _clear(); return; }
      var style = _ensureStyle();
      style.textContent = _buildCss(cfg);
      if (wp.type === 'video') _mountVideo(wp); else _removeVideo();
      _ensureMask();
      _ensureEdge();
    }

    // ---------------- 自定义账户头像 ----------------
    // 侧栏底部的账户行（.df-user-menu-btn）里是组织图标/用户头像的 <img> 或图标 fallback。
    // 用本地图片铺在头像槽位上，并隐藏内部内容。侧栏是异步渲染的，用 MutationObserver 等它出现。
    function _applyAvatar(cfg) {
      var url = cfg && !cfg.isOriginal && cfg.customAvatar ? _cfg.serverUrl + '/' + encodeURIComponent(cfg.customAvatar) : null;
      var st = _state.avatar;
      if (url) {
        if (!st) {
          st = _state.avatar = { styleEl: null, observer: null, url: null };
          st.styleEl = document.createElement('style');
          st.styleEl.id = 'claude-theme-avatar-style';
          (document.head || document.documentElement).appendChild(st.styleEl);
          st.observer = new MutationObserver(function () { _paintAvatar(st); });
          st.observer.observe(document.body, { childList: true, subtree: true });
        }
        if (st.url !== url) { st.url = url; st.styleEl.textContent = ''; _paintAvatar(st); }
      } else if (st) {
        try { if (st.observer) st.observer.disconnect(); st.styleEl.remove(); } catch (e) {}
        _state.avatar = null;
      }
    }
    function _paintAvatar(st) {
      // 头像槽位：账户按钮内类名为 df-on-rail 的方形槽（宽度 var(--df-leading-slot)）。
      // 不能用 > span:first-child——那会命中整行容器，悬停时整行被背景图拉宽。
      var css = '.dframe-sidebar .df-user-menu-btn .df-on-rail{background-image:url("' + st.url + '") !important;background-size:cover !important;background-position:center !important;border-radius:6px !important;overflow:hidden !important;}'
        + '.dframe-sidebar .df-user-menu-btn .df-on-rail > *{opacity:0 !important;}'
        + '.dframe-sidebar .df-user-menu-btn .df-on-rail img,.dframe-sidebar .df-user-menu-btn .df-on-rail svg{display:none !important;}';
      if (st.styleEl.textContent !== css) st.styleEl.textContent = css;
    }

    function _sync() {
      _fetchJson(_cfg.serverUrl + '/api/slots').then(function(cfg){
        if (!cfg || !cfg.revision) return;
        if (cfg.revision === _state.lastRev) return;
        _apply(cfg);
      });
    }

    function _start() {
      if (!_isMainDoc()) return;
      _sync();
      if (_state.timer) clearInterval(_state.timer);
      _state.timer = setInterval(_sync, 1500);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', _start, { once: true });
    } else {
      _start();
    }
  } catch (e) {}
})();
${MARKER_PRELOAD_END}
`;
}

function stripMarked(content, startMarker, endMarker) {
  const s = content.indexOf(startMarker);
  if (s === -1) return content;
  const e = content.indexOf(endMarker, s);
  if (e === -1) return content;
  return content.slice(0, s) + content.slice(e + endMarker.length);
}

function stripSourceMapComment(text) {
  return text.replace(/\n?\/\/# sourceMappingURL=[^\n]*\n?$/, '\n');
}

// ---------------------------------------------------------------------------
// Patch: app.asar (main hook + preload hook + CSP)
// ---------------------------------------------------------------------------

function patchAppAsar(info, log = () => {}) {
  const h = asar.readHeader(info.appAsarPath);
  const mainEntry = asar.getEntry(h.header, '.vite/build/index.pre.js');
  const preloadEntry = asar.getEntry(h.header, '.vite/build/mainView.js');
  if (!mainEntry || !preloadEntry) {
    throw new Error('Claude Desktop 版本不兼容：未找到 .vite/build/index.pre.js 或 mainView.js');
  }
  const replaces = {};

  let mainText = asar.readEntryBuffer(info.appAsarPath, mainEntry, h.baseOffset).toString('utf8');
  let preloadText = asar.readEntryBuffer(info.appAsarPath, preloadEntry, h.baseOffset).toString('utf8');
  mainText = stripMarked(mainText, MARKER_MAIN_START, MARKER_MAIN_END);
  preloadText = stripMarked(preloadText, MARKER_PRELOAD_START, MARKER_PRELOAD_END);
  mainText = stripSourceMapComment(mainText) + buildMainHook();
  preloadText = stripSourceMapComment(preloadText) + buildPreloadHook();
  replaces['.vite/build/index.pre.js'] = mainText;
  replaces['.vite/build/mainView.js'] = preloadText;

  // CSP: allow the local media server in connect-src / img-src / media-src.
  // The CSP literal may already be patched on a second run, so detect it via isCspPatched first.
  const cspAlready = isCspPatched(info.appAsarPath);
  let cspPatched = cspAlready;
  const bld = h.header.files['.vite'].files.build.files;
  if (!cspAlready) {
    for (const name of Object.keys(bld)) {
      if (!name.endsWith('.js') || name.length > 60) continue;
      const e = bld[name];
      if (!e.size || e.size > 12000000) continue;
      let s = asar.readEntryBuffer(info.appAsarPath, e, h.baseOffset).toString('utf8');
      if (!s.includes('"connect-src":[]')) continue;
      let t = s;
      if (!t.includes('"connect-src":["' + MEDIA_SERVER + '"]')) {
        t = t.replace('"connect-src":[]', '"connect-src":["' + MEDIA_SERVER + '"]');
      }
      if (!t.includes('"img-src":["data:","blob:","' + MEDIA_SERVER + '"]')) {
        t = t.replace('"img-src":["data:","blob:"]', '"img-src":["data:","blob:","' + MEDIA_SERVER + '"]');
      }
      if (!t.includes('["media-src","\'self\'","blob:","' + MEDIA_SERVER + '"]')) {
        t = t.replace('["media-src","\'self\'","blob:"]', '["media-src","\'self\'","blob:","' + MEDIA_SERVER + '"]');
      }
      if (t !== s) {
        replaces['.vite/build/' + name] = t;
        cspPatched = true;
      } else if (s.includes(MEDIA_SERVER)) {
        cspPatched = true;
      }
      break;
    }
  }
  if (!cspPatched) log('WARN: CSP literal not found; media server may be blocked by CSP');

  const tmp = tempPathFor(info.appAsarPath, '.new');
  const res = asar.applyModifications(info.appAsarPath, tmp, { replace: replaces });
  if (!res.changed.length) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    log('app.asar already patched; nothing to change');
    return res;
  }
  grantWriteAccess(info.appAsarPath);
  fs.copyFileSync(tmp, info.appAsarPath);
  try { fs.unlinkSync(tmp); } catch (_) {}
  log('app.asar patched: ' + res.changed.map(c => c.path).join(', '));
  return res;
}

// ---------------------------------------------------------------------------
// Patch: ion-dist.asar (zh-CN language pack)
// ---------------------------------------------------------------------------

function patchIonForI18n(info, assetsDir, log = () => {}) {
  const h = asar.readHeader(info.ionAsarPath);
  const replaces = {};
  const adds = {};

  const zhMain = path.join(assetsDir, 'ion-dist', 'zh-CN.json');
  const zhDyn = path.join(assetsDir, 'ion-dist', 'dynamic', 'zh-CN.json');
  const zhFrame = path.join(assetsDir, 'frame-shell', 'zh-CN.json');
  const zhDesktop = path.join(assetsDir, 'desktop-shell', 'zh-CN.json');
  if (fs.existsSync(zhMain)) adds['i18n/zh-CN.json'] = fs.readFileSync(zhMain);
  if (fs.existsSync(zhDyn)) adds['i18n/dynamic/zh-CN.json'] = fs.readFileSync(zhDyn);
  if (fs.existsSync(zhFrame)) adds['i18n/frame-shell/zh-CN.json'] = fs.readFileSync(zhFrame);

  const listOld = '["en-US","de-DE","fr-FR","ko-KR","ja-JP","es-419","es-ES","it-IT","hi-IN","pt-BR","id-ID"]';
  const listNew = '["en-US","de-DE","fr-FR","ko-KR","ja-JP","es-419","es-ES","it-IT","hi-IN","pt-BR","id-ID","zh-CN"]';
  const mapOld = ',"id-ID":"id"}';
  const mapNew = ',"id-ID":"id","zh-CN":"zh"}';
  const dispOld = '"id-ID":{name:"Indonesian (Indonesia)",localName:"Indonesia (Indonesia)"}}';
  const dispNew = '"id-ID":{name:"Indonesian (Indonesia)",localName:"Indonesia (Indonesia)"},"zh-CN":{name:"Chinese (Simplified)",localName:"简体中文"}}';
  const dispOld2 = '"id-ID":{name:"Indonesian (Indonesia)",localName:"Indonesia (Indonesia)"},';
  const dispNew2 = '"id-ID":{name:"Indonesian (Indonesia)",localName:"Indonesia (Indonesia)"},"zh-CN":{name:"Chinese (Simplified)",localName:"简体中文"},';

  const idxEntry = asar.getEntry(h.header, 'index.html');
  if (idxEntry) {
    const idxRaw = asar.readEntryBuffer(info.ionAsarPath, idxEntry, h.baseOffset).toString('utf8');
    let idx = idxRaw;
    const zhHash = fs.existsSync(zhMain) ? crypto.createHash('sha256').update(fs.readFileSync(zhMain)).digest('hex').slice(0, 12) : null;
    const dynHash = fs.existsSync(zhDyn) ? crypto.createHash('sha256').update(fs.readFileSync(zhDyn)).digest('hex').slice(0, 12) : null;
    if (!/zh-CN:/.test(idx)) {
      if (zhHash && dynHash) {
        idx = idx.replace(/data-i18n-catalogs="([^"]*)"/, function(m, g){ return 'data-i18n-catalogs="' + g + ',zh-CN:' + zhHash + '.' + dynHash + '"'; });
      }
    } else if (zhHash && dynHash) {
      // 已有 zh-CN 条目时校验哈希（?v= 缓存参数），与真实文件 sha256 不一致则校正
      idx = idx.replace(/zh-CN:[0-9a-f]+\.[0-9a-f]+/, 'zh-CN:' + zhHash + '.' + dynHash);
    }
    if (idx !== idxRaw) replaces['index.html'] = idx;
  }
  const fsEntry = asar.getEntry(h.header, 'frame-shell.html');
  if (fsEntry) {
    const fshRaw = asar.readEntryBuffer(info.ionAsarPath, fsEntry, h.baseOffset).toString('utf8');
    let fsh = fshRaw;
    if (!/data-shipped="[^"]*zh-CN/.test(fsh)) fsh = fsh.replace(/data-shipped="([^"]*)"/, function(m, g){ return 'data-shipped="' + g + ',zh-CN"'; });
    const zHash = fs.existsSync(zhFrame) ? crypto.createHash('sha256').update(fs.readFileSync(zhFrame)).digest('hex').slice(0, 8) : null;
    if (!/data-catalogs="[^"]*zh-CN/.test(fsh)) {
      if (zHash) fsh = fsh.replace(/data-catalogs="([^"]*)"/, function(m, g){ return 'data-catalogs="' + g + ',zh-CN:' + zHash + '"'; });
    } else if (zHash) {
      fsh = fsh.replace(/zh-CN:[0-9a-f]+/, 'zh-CN:' + zHash);
    }
    if (fsh !== fshRaw) replaces['frame-shell.html'] = fsh;
  }

  const v1 = h.header.files.assets && h.header.files.assets.files && h.header.files.assets.files.v1;
  if (v1 && v1.files) {
    for (const name of Object.keys(v1.files)) {
      if (!name.endsWith('.js')) continue;
      const entry = v1.files[name];
      if (!entry.size || entry.size > 3000000) continue;
      const s = asar.readEntryBuffer(info.ionAsarPath, entry, h.baseOffset).toString('utf8');
      if (!s.includes('"en-US"') && !s.includes('"de-DE"')) continue;
      let t = s;
      if (t.includes(listOld)) t = t.split(listOld).join(listNew);
      if (t.includes(mapOld) && !t.includes(mapNew)) t = t.split(mapOld).join(mapNew);
      if (t.includes(dispOld) && !t.includes(dispNew)) t = t.split(dispOld).join(dispNew);
      if (t.includes(dispOld2) && !t.includes('"zh-CN":{name:"Chinese (Simplified)"')) t = t.split(dispOld2).join(dispNew2);
      if (t !== s) replaces['assets/v1/' + name] = t;
    }
  }

  if (!Object.keys(replaces).length && !Object.keys(adds).length) {
    log('ion-dist.asar i18n already present; nothing to change');
    return { changed: [], removed: [] };
  }
  const tmp = tempPathFor(info.ionAsarPath, '.new');
  const res = asar.applyModifications(info.ionAsarPath, tmp, { replace: replaces, add: adds });
  grantWriteAccess(info.ionAsarPath);
  fs.copyFileSync(tmp, info.ionAsarPath);
  try { fs.unlinkSync(tmp); } catch (_) {}
  log('ion-dist.asar patched: ' + res.changed.length + ' entries');
  return res;
}

// ---------------------------------------------------------------------------
// Patch: app.asar desktop-shell i18n (resources/i18n/zh-CN.json + locale map)
// ---------------------------------------------------------------------------

const APP_I18N_ENTRY = 'resources/i18n/zh-CN.json';

function isAppI18nPresent(appAsarPath) {
  try {
    const h = asar.readHeader(appAsarPath);
    return !!asar.getEntry(h.header, APP_I18N_ENTRY);
  } catch (_) { return false; }
}

// The locale map's minified variable name changes on every build (JMe in 19.39161.1,
// ZMe in 19.39161.4), so it is located by its contents, not by name.
const LOCALE_MAP_HEAD = '={en:"en-US",de:"de-DE",fr:"fr-FR",ko:"ko-KR",ja:"ja-JP"';

function findLocaleMap(s) {
  const head = s.indexOf(LOCALE_MAP_HEAD);
  if (head < 0) return null;
  const end = s.indexOf('};', head);
  if (end < 0) return null;
  return { start: head, end: end + 2, map: s.slice(head, end + 2) };
}

function isMainLocalePatched(appAsarPath) {
  try {
    const h = asar.readHeader(appAsarPath);
    const bld = h.header.files['.vite'].files.build.files;
    for (const name of Object.keys(bld)) {
      if (!name.endsWith('.js') || name.length > 60) continue;
      const e = bld[name];
      if (!e.size || e.size > 12000000) continue;
      const s = asar.readEntryBuffer(appAsarPath, e, h.baseOffset).toString('utf8');
      const m = findLocaleMap(s);
      if (m) return m.map.includes('"zh":"zh-CN"');
    }
    return false;
  } catch (_) { return false; }
}

// gatedMessagesFor (app.asar/.vite/build/index.chunk-*.js) resolves the renderer language from a
// whitelist `r="en-US.de-DE...".split(".")` via m({appLocale, accountLocale}), falling back to en-US
// when the code is absent. Newer builds whitelist `zh-Hans` (and many minor languages) but not
// `zh-CN`, so injecting zh-CN packs alone leaves the UI in English.
// Two edits make it return zh-CN: add zh-CN to the whitelist, and prefer the account's locale
// over the x-app-locale header (the header carries en-US on a fresh boot before any switch).
const GATED_LIST_RE = /"(en-US\.de-DE\.[a-zA-Z0-9.\-]+)"\.split\("\."\)/g;

// 只校验我们自己生成的代码片段（不要用工具自身的 V8 去编译整份 Claude 代码：
// Claude 45 使用 `await using` 等新语法，工具若是 Electron 33 的 V8 会误报语法错误）。
function assertFragmentParses(code, label) {
  const vm = require('vm');
  try { new vm.Script(code, { filename: label }); }
  catch (e) { throw new Error(label + ' 生成代码语法错误（已中止写入）: ' + e.message); }
}

function patchGatedLocaleWhitelist(s, enable) {
  let t = s;
  // 1) whitelist: add/remove zh-CN inside the dotted list
  t = t.replace(GATED_LIST_RE, (m, inner) => {
    const list = inner.split('.');
    const has = list.includes('zh-CN');
    if (enable && !has) {
      const i = list.indexOf('zh-Hans');
      if (i >= 0) list.splice(i, 0, 'zh-CN'); else list.push('zh-CN');
    } else if (!enable && has) {
      const i = list.indexOf('zh-CN');
      list.splice(i, 1);
    }
    return '"' + list.join('.') + '".split(".")';
  });
  // 2) prefer account locale over app-locale header: `(app||acc||"en-US")` <-> `(acc||app||"en-US")`
  //    (match only inside the m({appLocale,accountLocale}) function so we never touch unrelated code)
  const fnRe = /(function [A-Za-z0-9_$]+\(\{appLocale:[A-Za-z0-9_$]+,accountLocale:[A-Za-z0-9_$]+\}\)\{let [A-Za-z0-9_$]+=)\(([^()]+)"en-US"\)/;
  t = t.replace(fnRe, (m, head, body) => {
    const parts = body.split('||').map(x => x.trim()).filter(Boolean);
    if (parts.length < 2) return m;
    const paramsMatch = /\{appLocale:([A-Za-z0-9_$]+),accountLocale:([A-Za-z0-9_$]+)\}/.exec(m);
    const appVar = paramsMatch[1];
    const accVar = paramsMatch[2];
    let app = appVar;
    let acc = accVar;
    if (parts[0] === accVar) { acc = parts[0]; app = parts[1]; }
    const ordered = enable ? [acc, app] : [app, acc];
    return head + '(' + ordered.join('||') + '||"en-US")';
  });
  const fm = /function [A-Za-z0-9_$]+\(\{appLocale:[A-Za-z0-9_$]+,accountLocale:[A-Za-z0-9_$]+\}\)\{let [A-Za-z0-9_$]+=\([^)]*?"en-US"\)[\s\S]{0,120}?\}/.exec(t);
  if (fm) assertFragmentParses('(' + fm[0] + ')', 'gatedMessagesFor 语言选择函数 ');
  return t;
}

/**
 * Enable/disable desktop-shell (main process) Chinese localization inside app.asar:
 *   - resources/i18n/zh-CN.json  (main-process strings: menu, dialogs, tray...)
 *   - var JMe locale map: append `,"zh":"zh-CN"`
 * Theme hooks in app.asar are left untouched.
 */
function isGatedWhitelistPatched(appAsarPath) {
  try {
    const h = asar.readHeader(appAsarPath);
    const bld = h.header.files['.vite'].files.build.files;
    for (const name of Object.keys(bld)) {
      if (!name.endsWith('.js') || name.length > 60) continue;
      const e = bld[name];
      if (!e.size || e.size > 12000000) continue;
      const s = asar.readEntryBuffer(appAsarPath, e, h.baseOffset).toString('utf8');
      const m = /"en-US\.de-DE\.([a-zA-Z0-9.\-]+)"\.split\("\."\)/.exec(s);
      if (!m) continue;
      const list = m[1].split('.');
      if (!list.includes('zh-Hans')) continue;
      if (!list.includes('zh-CN')) return false;
      const f = /function [A-Za-z0-9_$]+\(\{appLocale:([A-Za-z0-9_$]+),accountLocale:([A-Za-z0-9_$]+)\}\)\{let [A-Za-z0-9_$]+=\(([A-Za-z0-9_$]+)\|\|([A-Za-z0-9_$]+)\|\|"en-US"\)/.exec(s);
      return !f || (f[3] === f[2] && f[4] === f[1]);
    }
    return true;
  } catch (_) { return false; }
}

function patchAppForI18n(info, assetsDir, enable, log = () => {}) {
  const h = asar.readHeader(info.appAsarPath);
  const replaces = {};
  const adds = {};
  const remove = [];
  const zhDesktop = path.join(assetsDir, 'desktop-shell', 'zh-CN.json');
  const bld = h.header.files['.vite'].files.build.files;

  for (const name of Object.keys(bld)) {
    if (!name.endsWith('.js') || name.length > 60) continue;
    const e = bld[name];
    if (!e.size || e.size > 12000000) continue;
    const s = asar.readEntryBuffer(info.appAsarPath, e, h.baseOffset).toString('utf8');
    const found = findLocaleMap(s);
    if (!found) continue;
    const { start: at, end, map } = found;
    let t = map;
    if (enable) {
      if (!map.includes('"zh":"zh-CN"')) t = map.replace('};', ',"zh":"zh-CN"};');
    } else if (map.includes('"zh":"zh-CN"')) {
      t = map.replace(',"zh":"zh-CN"};', '};');
    }
    if (t !== map) {
      replaces['.vite/build/' + name] = s.slice(0, at) + t + s.slice(end);
    }
    break;
  }

  // gatedMessagesFor 语言白名单：加入 zh-CN 并让账号语言优先（否则 zh-CN 被强制回退成 en-US）
  for (const name of Object.keys(bld)) {
    if (!name.endsWith('.js') || name.length > 60) continue;
    const e = bld[name];
    if (!e.size || e.size > 12000000) continue;
    const s = asar.readEntryBuffer(info.appAsarPath, e, h.baseOffset).toString('utf8');
    if (!s.includes('en-US.de-DE.') && !s.includes('{appLocale:')) continue;
    const t = patchGatedLocaleWhitelist(s, enable);
    if (t !== s) {
      const p = '.vite/build/' + name;
      replaces[p] = t;
      log('gatedMessagesFor locale whitelist updated: ' + p);
    }
  }

  const entry = asar.getEntry(h.header, APP_I18N_ENTRY);
  if (enable) {
    if (fs.existsSync(zhDesktop)) {
      const buf = fs.readFileSync(zhDesktop);
      const cur = entry && !entry.files ? asar.readEntryBuffer(info.appAsarPath, entry, h.baseOffset) : null;
      if (!cur || !cur.equals(buf)) adds[APP_I18N_ENTRY] = buf;
    }
  } else if (entry && !entry.files) {
    remove.push(APP_I18N_ENTRY);
  }

  if (!Object.keys(replaces).length && !Object.keys(adds).length && !remove.length) {
    log('app.asar i18n already ' + (enable ? 'present' : 'absent'));
    return { changed: [], removed: [] };
  }
  const tmp = tempPathFor(info.appAsarPath, '.new');
  const res = asar.applyModifications(info.appAsarPath, tmp, { replace: replaces, add: adds, remove });
  if (!res.changed.length && !res.removed.length) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    log('app.asar i18n already ' + (enable ? 'present' : 'absent'));
    return res;
  }
  grantWriteAccess(info.appAsarPath);
  fs.copyFileSync(tmp, info.appAsarPath);
  try { fs.unlinkSync(tmp); } catch (_) {}
  log('app.asar i18n ' + (enable ? 'enabled' : 'disabled') + ': ' + (res.changed.length + res.removed.length) + ' entries');
  return res;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function status(info) {
  const backupDir = getBackupDir(info.version);
  const pristineDir = getPristineDir(info.version);
  return {
    found: info.found,
    version: info.version,
    resourcesDir: info.resourcesDir,
    fuse: getFuseState(info.exePath),
    mainPatched: isMainPatched(info.appAsarPath),
    preloadPatched: isPreloadPatched(info.appAsarPath),
    cspPatched: isCspPatched(info.appAsarPath),
    i18nPresent: isI18nPresent(info.ionAsarPath),
    appI18nPresent: isAppI18nPresent(info.appAsarPath),
    localeMapPatched: isMainLocalePatched(info.appAsarPath),
    gatedWhitelistPatched: isGatedWhitelistPatched(info.appAsarPath),
    backupDir,
    preThemeExists: fs.existsSync(path.join(backupDir, 'pre-theme', 'app.asar.orig')),
    pristineExists: fs.existsSync(path.join(pristineDir, 'app.asar.orig'))
  };
}

module.exports = {
  FUSE_SENTINEL,
  MEDIA_SERVER,
  MEDIA_PORT,
  grantWriteAccess,
  getFuseState,
  patchFuse,
  ensureBackups,
  findPristineSource,
  getPristineDir,
  getPreThemeDir,
  isMainPatched,
  isPreloadPatched,
  isCspPatched,
  isI18nPresent,
  isAppI18nPresent,
  isMainLocalePatched,
  patchAppAsar,
  patchIonForI18n,
  patchAppForI18n,
  restoreTheme,
  restorePristine,
  status,
  assertWritable,
  isElevated
};
