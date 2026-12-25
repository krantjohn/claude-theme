/**
 * claude-theme 应用/还原逻辑：把主题补丁、汉化补丁应用到 Claude Desktop。
 */
const fs = require('./raw_fs');
const path = require('path');
const paths = require('./paths');
const patcher = require('./patcher');
const config = require('./config');

const ASSETS_DIR = path.join(paths.getAppRoot(), 'assets', 'zh-CN');

function getInfo() {
  const info = paths.findClaudeResources();
  if (!info.found) {
    throw new Error('未找到 Claude Desktop（WindowsApps/Claude_*）。请确认已安装 Claude 桌面端。');
  }
  return info;
}

function getStatus() {
  const info = paths.findClaudeResources();
  if (!info.found) return { found: false };
  const st = patcher.status(info);
  // custom-3p 模式：渲染层界面语言由 /api/bootstrap 返回的账号 locale 决定（cowork_account_settings.json）
  const files = paths.getClaudeAccountSettingsPaths();
  st.accountSettingsFiles = files.length;
  st.accountLocale = readAccountLocale(files[0]);
  return st;
}

function readAccountLocale(file) {
  if (!file) return null;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const p = json && json.__account_profile;
    return p && typeof p.locale === 'string' ? p.locale : null;
  } catch (_) { return null; }
}

/**
 * 写入 custom-3p 账号设置文件（cowork_account_settings.json）里的 __account_profile.locale。
 * 该值会被主进程 /api/bootstrap 桩作为 locale 返回给渲染层，决定界面语言。
 * onlyIfCurrent: 仅当当前值等于该值时才修改（用于关闭汉化时恢复英文）。
 */
function updateAccountLocale(locale, log, onlyIfCurrent) {
  let changed = 0;
  for (const file of paths.getClaudeAccountSettingsPaths()) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const json = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const prof = (json && typeof json.__account_profile === 'object' && json.__account_profile) || {};
      if (onlyIfCurrent && prof.locale !== onlyIfCurrent) continue;
      if (prof.locale === locale) continue;
      json.__account_profile = Object.assign({}, prof, { locale });
      fs.writeFileSync(file, JSON.stringify(json, null, 2), 'utf8');
      changed++;
      log('account locale -> ' + locale + ': ' + file);
    } catch (e) { log('warn: update account locale failed ' + file + ': ' + e.message); }
  }
  return changed;
}

/**
 * 应用主题（不含汉化）。返回 { ok, steps }
 * 需要先完全退出 Claude 桌面端：claude.exe 运行时会锁定，app.asar 也可能正被内存映射。
 */
function applyTheme(options = {}) {
  const log = options.log || (() => {});
  const info = getInfo();
  if (isClaudeRunningSync()) {
    throw new Error('Claude 桌面端正在运行，请先完全退出 Claude（系统托盘图标 → 退出）后再应用补丁');
  }
  paths.ensureThemeDirs();
  patcher.assertWritable(info.exePath, 'claude.exe');
  patcher.ensureBackups(info, log);
  let fuse;
  try {
    fuse = patcher.patchFuse(info.exePath);
  } catch (e) {
    throw new Error(isClaudeRunningSync()
      ? 'Claude 仍在运行，claude.exe 正被它占用。请先完全退出 Claude（包括系统托盘里的图标）后再试。'
      : '无法写入 claude.exe（' + e.message + '）。请确认 Claude 已完全退出，并以管理员身份运行。');
  }
  log('fuse: ' + fuse.result);
  patcher.patchAppAsar(info, log);
  return { ok: true, fuse: fuse.result, info };
}

/**
 * 应用或移除汉化。enable=true 时注入 zh-CN 语言包（ion-dist.asar + app.asar），false 时恢复英文。
 * 汉化开关只改语言资源，不触碰主题 hook（主进程 / preload / CSP 注入保持原样）。
 */
function applyI18n(enable, options = {}) {
  const log = options.log || (() => {});
  const info = getInfo();
  if (isClaudeRunningSync()) {
    throw new Error('Claude 桌面端正在运行，请先完全退出后再切换汉化');
  }
  if (enable) {
    patcher.assertWritable(info.ionAsarPath, 'ion-dist.asar');
    patcher.ensureBackups(info, log);
    patcher.patchIonForI18n(info, ASSETS_DIR, log);
    patcher.patchAppForI18n(info, ASSETS_DIR, true, log);
    for (const p of paths.getClaudeConfigPaths()) {
      try {
        const raw = fs.readFileSync(p, 'utf8');
        const json = JSON.parse(raw.replace(/^\uFEFF/, ''));
        json.locale = 'zh-CN';
        fs.writeFileSync(p, JSON.stringify(json, null, 2), 'utf8');
        log('locale -> zh-CN: ' + p);
      } catch (e) { log('warn: update locale failed ' + p + ': ' + e.message); }
    }
    // custom-3p：渲染层界面语言由账号设置里的 locale 决定，必须一并写入，否则启动后会被切回英文
    updateAccountLocale('zh-CN', log);
    return { ok: true, enabled: true };
  }
  // disable: restore ion-dist from pristine backup (official English), and remove main-process zh pack
  patcher.assertWritable(info.ionAsarPath, 'ion-dist.asar');
  const pristineDir = patcher.getPristineDir(info.version);
  const psrc = path.join(pristineDir, 'ion-dist.asar.orig');
  if (fs.existsSync(psrc)) {
    patcher.grantWriteAccess(info.ionAsarPath);
    fs.copyFileSync(psrc, info.ionAsarPath);
    log('ion-dist.asar restored from pristine backup');
  } else {
    const preDir = patcher.getPreThemeDir(info.version);
    const src = path.join(preDir, 'ion-dist.asar.orig');
    if (fs.existsSync(src)) {
      patcher.grantWriteAccess(info.ionAsarPath);
      fs.copyFileSync(src, info.ionAsarPath);
      log('ion-dist.asar restored from pre-theme snapshot');
    } else {
      log('warn: no ion-dist backup found; cannot restore English renderer');
    }
  }
  try { patcher.patchAppForI18n(info, ASSETS_DIR, false, log); } catch (e) { log('warn: remove app.asar i18n failed: ' + e.message); }
  for (const p of paths.getClaudeConfigPaths()) {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      const json = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (json.locale === 'zh-CN') {
        json.locale = 'en-US';
        fs.writeFileSync(p, JSON.stringify(json, null, 2), 'utf8');
        log('locale -> en-US: ' + p);
      }
    } catch (e) {}
  }
  updateAccountLocale('en-US', log, 'zh-CN');
  return { ok: true, enabled: false };
}

/** 还原到安装 claude-theme 之前的状态 */
function restoreTheme() {
  const info = getInfo();
  if (isClaudeRunningSync()) throw new Error('Claude 桌面端正在运行，请先完全退出后再还原');
  patcher.assertWritable(info.exePath, 'claude.exe');
  const n = patcher.restoreTheme(info);
  return { ok: n > 0, restored: n };
}

/** 彻底还原官方原版 */
function restorePristine() {
  const info = getInfo();
  if (isClaudeRunningSync()) throw new Error('Claude 桌面端正在运行，请先完全退出后再还原');
  patcher.assertWritable(info.exePath, 'claude.exe');
  const n = patcher.restorePristine(info);
  return { ok: n > 0, restored: n };
}

/** 检测 Claude 桌面端是否正在运行（同步，供写入前的快速检查） */
function isClaudeRunningSync() {
  if (process.platform !== 'win32') return false;
  try {
    const { execSync } = require('child_process');
    const out = execSync('tasklist /FI "IMAGENAME eq claude.exe" /NH', { windowsHide: true, timeout: 5000 }).toString();
    return /claude\.exe/i.test(out);
  } catch (_) { return false; }
}

/** 检测 Claude 桌面端是否正在运行 */
function isClaudeRunning() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    const { exec } = require('child_process');
    exec('tasklist /FI "IMAGENAME eq claude.exe" /NH', { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(/claude\.exe/i.test(stdout || ''));
    });
  });
}

/** 启动 Claude 桌面端（MSIX 应用通过 shell:AppsFolder 启动） */
function launchClaude() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    const { exec } = require('child_process');
    exec('explorer.exe shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude', { windowsHide: true }, () => resolve(true));
  });
}

/**
 * 强制结束后，Windows 释放 claude.exe / app.asar 的文件句柄可能比进程消失更晚。
 * 这里等到 Claude 进程消失、且这三个文件都能以写方式打开为止。
 * 返回 { ok, reason, file }；ok 为 false 时调用方不得继续写入。
 */
function waitForClaudeReleased(maxMs) {
  const info = getInfo();
  const files = [
    ['claude.exe', info.exePath],
    ['app.asar', info.appAsarPath],
    ['ion-dist.asar', info.ionAsarPath]
  ];
  const deadline = Date.now() + (maxMs || 15000);
  // 全新安装的机器上这些文件归 SYSTEM/TrustedInstaller 所有，管理员只有读权限：
  // 打开写句柄会 EPERM，与是否被占用无关。每个文件各自接管一次权限，之后区分两种失败码。
  const accessGranted = new Set();
  return new Promise((resolve) => {
    function probe() {
      // 只探测文件锁：能否写入由句柄决定，不在这里反复调用 tasklist
      // （execSync 的管道写入在 Electron 里可能以异步 EPIPE 事件抛出，反复轮询会放大风险）
      for (const [name, p] of files) {
        let fd = null;
        let err = null;
        try { fd = fs.openSync(p, 'r+'); } catch (e) { err = e; }
        finally { if (fd !== null) try { fs.closeSync(fd); } catch (_) {} }
        if (err) {
          if (err.code === 'EPERM' && !accessGranted.has(name)) {
            // 该文件还没接管过权限：先 takeown + icacls，然后重试本文件
            try { patcher.grantWriteAccess(p); } catch (_) {}
            accessGranted.add(name);
            let fd2 = null;
            try { fd2 = fs.openSync(p, 'r+'); } catch (e2) { err = e2; }
            finally { if (fd2 !== null) try { fs.closeSync(fd2); } catch (_) {} }
            if (!err) continue;
          }
          return name + ':' + (err.code || 'ERR');
        }
      }
      return true;
    }
    function tick() {
      const r = probe();
      if (r === true) return resolve({ ok: true });
      if (Date.now() >= deadline) {
        const isPerm = typeof r === 'string' && r.endsWith(':EPERM');
        const file = typeof r === 'string' ? r.split(':')[0] : '';
        return resolve({ ok: false, reason: isPerm ? 'permission' : 'locked', file });
      }
      setTimeout(tick, 500);
    }
    tick();
  });
}

function clearRuntimeCaches() {
  const names = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Session Storage', 'fcache'];
  for (const base of paths.getRuntimeCacheDirs()) {
    for (const n of names) {
      const t = path.join(base, n);
      try { if (fs.existsSync(t)) fs.rmSync(t, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

// ---------------- 一键应用（界面里「应用到 Claude 桌面端」的完整流程） ----------------
// Claude Theme 应用本身是独立进程：它结束 Claude 后不会跟着退出，所以可以在自己的
// 请求里完成整个流程，界面只需等待这个请求返回。

function killClaudeProcesses() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    const { execFile } = require('child_process');
    execFile('taskkill.exe', ['/IM', 'claude.exe', '/F', '/T'], { windowsHide: true, timeout: 30000 }, (err) => resolve(!err));
  });
}

/** 结束 Claude 并等到它的文件真正可写；失败时抛出带原因的错误 */
async function stopClaudeAndWait(log, maxMs) {
  log('正在退出 Claude…');
  await killClaudeProcesses();
  log('等待 Claude 的文件解除占用…');
  const r = await waitForClaudeReleased(maxMs || 30000);
  if (!r.ok) {
    throw new Error(r.reason === 'running'
      ? 'Claude 仍在运行，无法写入。请从系统托盘完全退出 Claude 后重试。'
      : r.reason === 'permission'
        ? '没有写入权限（' + (r.file || '未知文件') + ' 归系统所有且接管失败）。请右键 Claude Theme.exe 选择“以管理员身份运行”后重试。'
        : 'Claude 的程序文件仍被占用（' + (r.file || '未知文件') + '），请稍等几秒后重试；如果反复出现，请重启电脑后再试。');
  }
}

/**
 * 原子重启：结束 Claude → 等进程真正退出 → 重新启动 → 确认已启动（失败自动重试）。
 * 整个过程在调用进程内一次完成，不依赖发起请求的会话/连接是否还活着。
 */
async function restartClaude(options = {}) {
  const log = options.log || (() => {});
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (isClaudeRunningSync()) {
    log('正在退出 Claude…');
    await killClaudeProcesses();
    const deadline = Date.now() + 30000;
    while (isClaudeRunningSync() && Date.now() < deadline) await sleep(300);
    if (isClaudeRunningSync()) throw new Error('Claude 未能退出，请稍后重试');
    log('Claude 已退出');
  }
  log('正在启动 Claude…');
  for (let i = 0; i < 5; i++) {
    await launchClaude();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (isClaudeRunningSync()) { log('Claude 已重新启动'); return { ok: true, relaunched: true }; }
      await sleep(400);
    }
    log('第 ' + (i + 1) + ' 次启动未检测到 Claude 进程，重试…');
  }
  throw new Error('Claude 未能重新启动，请手动打开 Claude');
}

/**
 * 一键应用：退出 Claude → 等待文件释放 → 应用主题 → 开启中文汉化 → 重新启动 Claude。
 * 失败时也会尝试重新启动 Claude，返回 { ok, error, logs }。
 */
async function applyAll(options = {}) {
  const logs = [];
  const log = (m) => { logs.push(m); if (options.log) try { options.log(m); } catch (_) {} };
  const result = { ok: false, logs };
  let wasRunning = false;
  try {
    if (!patcher.isElevated()) {
      throw new Error('没有管理员权限，无法写入 Claude 的程序文件。请关闭 Claude Theme 后，右键 Claude Theme.exe 选择“以管理员身份运行”。');
    }
    const info = getInfo();
    wasRunning = isClaudeRunningSync();
    const wantZh = options.zh != null ? !!options.zh : config.loadConfig().chineseLocalization;
    await stopClaudeAndWait(log, 30000);
    log('正在应用主题补丁…');
    applyTheme({ log });
    if (wantZh) {
      log('正在开启中文汉化…');
      applyI18n(true, { log });
    } else {
      const curZh = patcher.isI18nPresent(info.ionAsarPath) || patcher.isAppI18nPresent(info.appAsarPath);
      if (curZh) {
        log('中文汉化已关闭，正在恢复英文…');
        applyI18n(false, { log });
      } else {
        log('中文汉化未开启，跳过汉化');
        updateAccountLocale('en-US', log, 'zh-CN');
      }
    }
    try {
      const cfg = config.loadConfig();
      cfg.chineseLocalization = wantZh;
      config.saveConfig(cfg);
    } catch (_) {}
    const st = getStatus();
    const themeOk = st.mainPatched && st.preloadPatched && st.cspPatched;
    const zhOk = wantZh ? (st.i18nPresent && st.appI18nPresent && st.localeMapPatched && st.gatedWhitelistPatched !== false) : true;
    if (!themeOk || !zhOk) throw new Error('补丁状态校验未通过，请到「状态与还原」页查看各项状态。');
    if (wasRunning) {
      log('正在重新启动 Claude…');
      await launchClaude();
    }
    result.ok = true;
    result.status = st;
    result.relaunched = wasRunning;
  } catch (e) {
    result.error = e.message;
    if (wasRunning) { try { await launchClaude(); } catch (_) {} }
  }
  return result;
}

module.exports = {
  ASSETS_DIR,
  getInfo,
  getStatus,
  readAccountLocale,
  updateAccountLocale,
  applyTheme,
  applyI18n,
  restoreTheme,
  restorePristine,
  clearRuntimeCaches,
  isClaudeRunning,
  isClaudeRunningSync,
  launchClaude,
  waitForClaudeReleased,
  killClaudeProcesses,
  stopClaudeAndWait,
  restartClaude,
  applyAll
};
