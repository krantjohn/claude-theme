/**
 * Claude Desktop (MSIX / WindowsApps) locator and config paths for claude-theme.
 */
const fs = require('./raw_fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const THEME_HOME = process.env.CLAUDE_THEME_HOME || path.join(os.homedir(), '.claude-theme');
const WALLPAPERS_DIR = path.join(THEME_HOME, 'wallpapers');
const BACKUPS_DIR = path.join(THEME_HOME, 'backups');
const WE_CACHE_DIR = path.join(THEME_HOME, 'we_cache');
const CONFIG_PATH = path.join(THEME_HOME, 'config.json');
const SLOTS_CONFIG_PATH = path.join(THEME_HOME, 'slots_config.json');

function ensureThemeDirs() {
  for (const d of [THEME_HOME, WALLPAPERS_DIR, BACKUPS_DIR, WE_CACHE_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}
  }
}

/**
 * 项目资源根目录（studio/public、assets 等）。
 * - 用 node / electron 直接运行源码：项目根目录
 * - 用 Electron 打包后：应用文件整体位于 <exe目录>/resources/app，资源也在其中
 */
function getAppRoot() {
  if (process.versions && process.versions.electron && process.resourcesPath) {
    // 仅当确实是打包布局（resources/app 存在）时才使用，开发模式下仍指向源码目录
    const packed = path.join(process.resourcesPath, 'app');
    try { if (fs.existsSync(path.join(packed, 'studio', 'public', 'index.html'))) return packed; } catch (_) {}
  }
  return path.join(__dirname, '..');
}

function looksLikeResources(dir) {
  if (!dir) return false;
  try {
    return fs.existsSync(path.join(dir, 'app.asar')) && fs.existsSync(path.join(dir, 'ion-dist.asar'));
  } catch (_) { return false; }
}

function parseVersionFromName(name) {
  // Claude_19.39161.1.0_x64__pzs8sxrjxfjjc
  const m = /^Claude_([\d.]+)_/.exec(name);
  if (!m) return [0, 0, 0, 0];
  return m[1].split('.').map(n => parseInt(n, 10) || 0);
}

function cmpVersionDesc(a, b) {
  const va = parseVersionFromName(a), vb = parseVersionFromName(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] || 0) - (va[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function findClaudeResources() {
  const checked = [];
  const fromEnv = process.env.CLAUDE_THEME_RESOURCES;
  if (fromEnv) {
    checked.push(fromEnv);
    const res = fromEnv.endsWith('resources') ? fromEnv : path.join(fromEnv, 'resources');
    if (looksLikeResources(res)) return buildInfo(res, checked);
  }

  const winApps = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
  try {
    const dirs = fs.readdirSync(winApps)
      .filter(n => n.startsWith('Claude_'))
      .sort(cmpVersionDesc);
    for (const d of dirs) {
      const res = path.join(winApps, d, 'app', 'resources');
      checked.push(res);
      if (looksLikeResources(res)) return buildInfo(res, checked);
    }
  } catch (_) {}

  // Fallback: PowerShell Get-AppxPackage
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-AppxPackage -Name Claude | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation"
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
    if (out) {
      const res = path.join(out, 'app', 'resources');
      checked.push(res);
      if (looksLikeResources(res)) return buildInfo(res, checked);
    }
  } catch (_) {}

  return { found: false, checkedPaths: checked };
}

function buildInfo(resourcesDir, checkedPaths) {
  const appDir = path.dirname(resourcesDir);
  const exePath = path.join(appDir, 'claude.exe');
  const exePathAlt = path.join(appDir, 'Claude.exe');
  let version = '';
  try { version = fs.readFileSync(path.join(appDir, 'version'), 'utf8').trim(); } catch (_) {}
  if (!version) {
    // app.asar is binary; try package.json inside it
    try {
      const asar = require('./asar_io');
      const h = asar.readHeader(path.join(resourcesDir, 'app.asar'));
      const e = asar.getEntry(h.header, 'package.json');
      if (e) version = JSON.parse(asar.readEntryBuffer(path.join(resourcesDir, 'app.asar'), e, h.baseOffset).toString('utf8')).version || '';
    } catch (_) {}
  }
  return {
    found: true,
    resourcesDir,
    appDir,
    exePath: fs.existsSync(exePath) ? exePath : (fs.existsSync(exePathAlt) ? exePathAlt : exePath),
    appAsarPath: path.join(resourcesDir, 'app.asar'),
    ionAsarPath: path.join(resourcesDir, 'ion-dist.asar'),
    version: version || 'unknown',
    checkedPaths
  };
}

function getVersionBackupDir(version) {
  return path.join(BACKUPS_DIR, version);
}

function getClaudeConfigPaths() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return [
    path.join(local, 'Claude-3p', 'config.json'),
    path.join(local, 'Claude', 'config.json'),
    path.join(roaming, 'Claude', 'config.json')
  ].filter(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
}

function getRuntimeCacheDirs() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [
    path.join(local, 'Claude-3p'),
    path.join(local, 'Claude')
  ].filter(p => { try { return fs.existsSync(p); } catch (_) { return false; } });
}

/**
 * custom-3p 模式的账号设置文件（cowork_account_settings.json）：
 *   <userData>/local-agent-mode-sessions/<account8|accountUuid>/<org8|orgUuid>/cowork_account_settings.json
 * 其中的 __account_profile.locale 是 /api/bootstrap 返回给渲染层的账号语言，决定界面语言。
 */
function getClaudeAccountSettingsPaths(baseDirs) {
  const dirs = baseDirs || getRuntimeCacheDirs();
  const out = [];
  for (const base of dirs) {
    const root = path.join(base, 'local-agent-mode-sessions');
    let accounts = [];
    try {
      accounts = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'skills-plugin');
    } catch (_) { continue; }
    for (const acc of accounts) {
      const accDir = path.join(root, acc.name);
      let orgs = [];
      try {
        orgs = fs.readdirSync(accDir, { withFileTypes: true }).filter(d => d.isDirectory());
      } catch (_) { continue; }
      for (const org of orgs) {
        const f = path.join(accDir, org.name, 'cowork_account_settings.json');
        try { if (fs.statSync(f).isFile()) out.push(f); } catch (_) {}
      }
    }
  }
  return out;
}

module.exports = {
  THEME_HOME,
  WALLPAPERS_DIR,
  BACKUPS_DIR,
  WE_CACHE_DIR,
  CONFIG_PATH,
  SLOTS_CONFIG_PATH,
  getAppRoot,
  ensureThemeDirs,
  findClaudeResources,
  getVersionBackupDir,
  getClaudeConfigPaths,
  getRuntimeCacheDirs,
  getClaudeAccountSettingsPaths,
  cmpVersionDesc
};
