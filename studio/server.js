/**
 * claude-theme 工作台后端：本地 HTTP 服务，端口 8322。
 * 提供静态页面 + REST API（状态、壁纸扫描、应用、汉化、还原）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const paths = require('../core/paths');
const config = require('../core/config');
const themeEngine = require('../core/theme_engine');
const apply = require('../core/apply');
const patcher = require('../core/patcher');

const PORT = 8322;
const PUBLIC_DIR = path.join(paths.getAppRoot(), 'studio', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.mp4': 'video/mp4', '.webm': 'video/webm'
};

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 20 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (_) { resolve({}); } });
  });
}

function getWeList(search, typeFilter) {
  try {
    const bridge = require('../core/wallpaper_engine_bridge');
    const list = bridge.scanWorkshopWallpapers({ search: search || '', typeFilter: typeFilter || 'all', refresh: false });
    return list.map(w => ({
      id: w.id, index: w.index, title: w.title, mediaType: w.mediaType, rawType: w.rawType,
      category: bridge.categoryOf(w),
      isPkgBacked: !!w.isPkgBacked, isSceneDynamic: !!w.isSceneDynamic, sizeMb: w.sizeMb,
      width: w.width || 0, height: w.height || 0, createdAt: w.createdAt || 0, sizeBytes: w.sizeBytes || 0,
      createdAtFormatted: w.createdAtFormatted,
      tags: w.tags || [], description: w.description || '',
      previewUrl: w.previewPath ? '/api/preview?p=' + encodeURIComponent(w.previewPath) : ''
    }));
  } catch (e) { return []; }
}

function isClaudeRunning() {
  return apply.isClaudeRunning();
}

function pickLocalMediaFile() {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('仅支持 Windows'));
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.OpenFileDialog;',
      '$d.Title = "选择本地壁纸文件";',
      '$d.Filter = "图片与视频|*.mp4;*.webm;*.mov;*.m4v;*.jpg;*.jpeg;*.png;*.gif;*.webp;*.bmp|所有文件|*.*";',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.FileName }'
    ].join(' ');
    const { execFile } = require('child_process');
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const fp = String(stdout || '').trim();
      if (!fp) return reject(new Error('未选择文件'));
      resolve(fp);
    });
  });
}

function killClaude() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    exec('taskkill /IM claude.exe /F /T', { windowsHide: true }, (err) => resolve(!err));
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    // ---- API ----
    if (p === '/api/status' && req.method === 'GET') {
      let st = { found: false };
      try { st = apply.getStatus(); } catch (e) { st = { found: false, error: e.message }; }
      st.running = await isClaudeRunning();
      st.config = config.loadConfig();
      // 当前壁纸的静态预览图（视频壁纸为配套海报图），供界面显示
      const wp = themeEngine.getCurrentWallpaperPreview();
      st.wallpaperPreviewUrl = wp ? '/api/preview?p=' + encodeURIComponent(wp) : '';
      st.port = PORT;
      st.elevated = patcher.isElevated();
      return sendJson(res, 200, st);
    }    if (p === '/api/we' && req.method === 'GET') {
      const list = getWeList(u.searchParams.get('search') || '', u.searchParams.get('type') || 'all');
      return sendJson(res, 200, { ok: true, list });
    }
    if (p === '/api/preview' && req.method === 'GET') {
      const fp = u.searchParams.get('p');
      if (!fp || !fs.existsSync(fp)) { res.writeHead(404); res.end(); return; }
      const ext = path.extname(fp).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'max-age=3600' });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    if (p === '/api/apply-wallpaper' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const cfg = await themeEngine.applyWallpaper({ weId: body.weId, path: body.path, previewPath: body.previewPath, title: body.title }, { position: body.position, darkMaskOpacity: body.darkMaskOpacity });
        return sendJson(res, 200, { ok: true, config: cfg });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/apply-local-wallpaper' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const cfg = await themeEngine.applyLocalWallpaper(body.path, { position: body.position, darkMaskOpacity: body.darkMaskOpacity });
        return sendJson(res, 200, { ok: true, config: cfg });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/pick-file' && req.method === 'POST') {
      try {
        const fp = await pickLocalMediaFile();
        return sendJson(res, 200, { ok: true, path: fp });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/launch' && req.method === 'POST') {
      try {
        await apply.launchClaude();
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    if (p === '/api/kill' && req.method === 'POST') {
      try {
        const killed = await killClaude();
        return sendJson(res, 200, { ok: true, killed });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    // 原子重启：关闭 → 等待退出 → 重新拉起 → 确认已启动，全程在本进程内一次完成。
    // 请求方（比如 Claude 里发起的调用）即使随 Claude 一起断开，流程也会继续跑完。
    if (p === '/api/restart' && req.method === 'POST') {
      req.on('error', () => {});
      res.on('error', () => {});
      try {
        const r = await apply.restartClaude({});
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 200, { ok: true, relaunched: r.relaunched });
      } catch (e) {
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }
    if (p === '/api/options' && req.method === 'POST') {
      const body = await readBody(req);
      const cfg = themeEngine.setOptions(body || {});
      return sendJson(res, 200, { ok: true, config: cfg });
    }
    // 自定义账户头像：body.path 为本地图片路径，null/空清除
    if (p === '/api/custom-avatar' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const cfg = body && body.path ? themeEngine.setCustomAvatar(body.path) : themeEngine.setCustomAvatar(null);
        return sendJson(res, 200, { ok: true, config: cfg });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    }
    if (p === '/api/reset' && req.method === 'POST') {
      const cfg = themeEngine.resetToOriginal();
      return sendJson(res, 200, { ok: true, config: cfg });
    }
    // 写入类操作前：等到 Claude 进程结束且文件句柄已释放。失败时返回明确原因，不动任何文件。
    async function ensureReleased() {
      const r = await apply.waitForClaudeReleased(15000);
      if (r.ok) return null;
      const error = r.reason === 'running'
        ? 'Claude 仍在运行，无法写入。请先完全退出 Claude（包括系统托盘里的图标）后重试。'
        : 'Claude 已退出，但 ' + r.file + ' 仍被占用，暂时无法写入。请稍等几秒后重试；如果反复出现，请重启电脑后再试。';
      return error;
    }
    // 一键应用：退出 Claude → 等待文件释放 → 应用主题 → 开启汉化 → 重新启动 Claude
    if (p === '/api/apply-all' && req.method === 'POST') {
      // 请求来自 Claude Theme 自己的窗口；Claude 被关闭时连接可能断开，但流程要继续跑完
      req.on('error', () => {});
      res.on('error', () => {});
      const r = await apply.applyAll({});
      try {
        if (res.destroyed || res.writableEnded) return;
        if (r.ok) return sendJson(res, 200, { ok: true, logs: r.logs, relaunched: r.relaunched });
        return sendJson(res, 500, { ok: false, error: r.error, logs: r.logs });
      } catch (_) { return; }
    }
    if (p === '/api/apply-theme' && req.method === 'POST') {
      const logs = [];
      try {
        const busy = await ensureReleased();
        if (busy) return sendJson(res, 409, { ok: false, error: busy, logs });
        const r = apply.applyTheme({ log: m => logs.push(m) });
        return sendJson(res, 200, { ok: true, fuse: r.fuse, logs });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message, logs }); }
    }
    if (p === '/api/i18n' && req.method === 'POST') {
      const body = await readBody(req);
      const logs = [];
      // 写入类接口：请求方可能随 Claude 一起断开，整个流程仍要跑完并在需要时重新拉起 Claude
      req.on('error', () => {});
      res.on('error', () => {});
      let wasRunning = false;
      try {
        wasRunning = apply.isClaudeRunningSync();
        const busy = await ensureReleased();
        if (busy) return sendJson(res, 409, { ok: false, error: busy, logs });
        const r = apply.applyI18n(!!body.enable, { log: m => logs.push(m) });
        const cfg = config.loadConfig();
        cfg.chineseLocalization = !!body.enable;
        config.saveConfig(cfg);
        if (wasRunning) { try { await apply.restartClaude({}); } catch (e) { logs.push('重启 Claude 失败: ' + e.message); } }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 200, { ok: true, enabled: r.enabled, logs, relaunched: wasRunning });
      } catch (e) {
        if (wasRunning) { try { await apply.restartClaude({}); } catch (_) {} }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 500, { ok: false, error: e.message, logs });
      }
    }
    if (p === '/api/restore-theme' && req.method === 'POST') {
      const logs = [];
      req.on('error', () => {});
      res.on('error', () => {});
      let wasRunning = false;
      try {
        wasRunning = apply.isClaudeRunningSync();
        const busy = await ensureReleased();
        if (busy) return sendJson(res, 409, { ok: false, error: busy, logs });
        const r = apply.restoreTheme(); apply.clearRuntimeCaches();
        if (wasRunning) { try { await apply.restartClaude({}); } catch (e) { logs.push('重启 Claude 失败: ' + e.message); } }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 200, { ok: true, restored: r.restored, logs, relaunched: wasRunning });
      }
      catch (e) {
        if (wasRunning) { try { await apply.restartClaude({}); } catch (_) {} }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 500, { ok: false, error: e.message, logs });
      }
    }
    if (p === '/api/restore-pristine' && req.method === 'POST') {
      const logs = [];
      req.on('error', () => {});
      res.on('error', () => {});
      let wasRunning = false;
      try {
        wasRunning = apply.isClaudeRunningSync();
        const busy = await ensureReleased();
        if (busy) return sendJson(res, 409, { ok: false, error: busy, logs });
        const r = apply.restorePristine(); apply.clearRuntimeCaches();
        if (wasRunning) { try { await apply.restartClaude({}); } catch (e) { logs.push('重启 Claude 失败: ' + e.message); } }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 200, { ok: true, restored: r.restored, logs, relaunched: wasRunning });
      }
      catch (e) {
        if (wasRunning) { try { await apply.restartClaude({}); } catch (_) {} }
        if (res.destroyed || res.writableEnded) return;
        return sendJson(res, 500, { ok: false, error: e.message, logs });
      }
    }

    // ---- static ----
    let rel = p === '/' ? '/index.html' : p;
    const fp = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[\/\\])+/, ''));
    if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(fp).pipe(res);
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: e.message }); } catch (_) {}
  }
});

if (require.main === module) {
  paths.ensureThemeDirs();
  server.listen(PORT, '127.0.0.1', () => {
    console.log('Claude Theme Studio: http://127.0.0.1:' + PORT);
  });
}

module.exports = { server, PORT };
