/**
 * claude-theme 配置管理：~/.claude-theme/slots_config.json
 *
 * 配置结构:
 *   revision         每次修改自增，渲染层据此热更新
 *   isOriginal       true 时完全不应用主题
 *   wallpaper        { file, type: 'video'|'image'|'none', version, position, poster, darkMaskOpacity }
 *   liquidGlass      boolean  液态玻璃输入框
 *   transparentSidebar / transparentHeader  boolean
 *   chineseLocalization  boolean  汉化开关（由 workbench 应用）
 */
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

function defaultConfig() {
  return {
    revision: 1,
    isOriginal: true,
    wallpaper: { type: 'none', file: '', version: 0, position: '50% 50%', darkMaskOpacity: 35 },
    liquidGlass: true,
    transparentSidebar: true,
    transparentHeader: true,
    chineseLocalization: false,
    customAvatar: ''   // 侧栏账户头像的自定义图片文件名（存放在 wallpapers 目录）
  };
}

function loadConfig() {
  try {
    if (fs.existsSync(paths.SLOTS_CONFIG_PATH)) {
      const raw = fs.readFileSync(paths.SLOTS_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
      const cfg = JSON.parse(raw);
      return Object.assign(defaultConfig(), cfg, {
        wallpaper: Object.assign(defaultConfig().wallpaper, cfg.wallpaper || {})
      });
    }
  } catch (_) {}
  return defaultConfig();
}

function saveConfig(cfg) {
  paths.ensureThemeDirs();
  const next = Object.assign(defaultConfig(), cfg);
  next.revision = Date.now();
  fs.writeFileSync(paths.SLOTS_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

module.exports = { defaultConfig, loadConfig, saveConfig };
