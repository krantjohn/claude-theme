#!/usr/bin/env node
/**
 * claude-theme CLI 入口（可选；主要使用工作台 UI：studio/server.js）
 *
 * 用法:
 *   node cli.js status
 *   node cli.js list [关键词] [--type video|image]
 *   node cli.js apply-we <工坊ID|序号> [--position "50% 50%"] [--mask 35]
 *   node cli.js apply-local <文件路径>
 *   node cli.js install            应用主题补丁到 Claude 桌面端
 *   node cli.js i18n on|off        开启/关闭汉化
 *   node cli.js reset              恢复原版外观（实时）
 *   node cli.js restore            还原主题到安装前
 *   node cli.js restore-pristine   彻底还原官方原版
 *   node cli.js studio             启动工作台（http://127.0.0.1:8322）
 */
const path = require('path');
const paths = require('./core/paths');
const config = require('./core/config');
const themeEngine = require('./core/theme_engine');
const apply = require('./core/apply');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

function log(m) { console.log('[claude-theme] ' + m); }

async function main() {
  const cmd = process.argv[2] || 'status';
  paths.ensureThemeDirs();

  if (cmd === 'status') {
    const st = apply.getStatus();
    console.log(JSON.stringify(Object.assign({}, st, { config: config.loadConfig(), claudeRunning: await apply.isClaudeRunning() }), null, 2));
    return;
  }
  if (cmd === 'list') {
    const bridge = require('./core/wallpaper_engine_bridge');
    const kw = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
    const list = bridge.scanWorkshopWallpapers({ search: kw, typeFilter: arg('type', 'all'), refresh: false });
    console.log(bridge.formatWallpaperTable(list, 200));
    return;
  }
  if (cmd === 'apply-we') {
    const id = process.argv[3];
    if (!id) throw new Error('缺少工坊 ID 或序号');
    log('正在应用壁纸 ' + id + ' …');
    const cfg = await themeEngine.applyWallpaper({ weId: id }, { position: arg('position'), darkMaskOpacity: arg('mask') != null ? parseInt(arg('mask'), 10) : undefined });
    log('已应用: ' + cfg.wallpaper.title + ' (' + cfg.wallpaper.type + ')');
    const st = apply.getStatus();
    if (!(st.mainPatched && st.preloadPatched && st.cspPatched)) log('提示: 尚未安装主题补丁，请运行 node cli.js install');
    return;
  }
  if (cmd === 'apply-local') {
    const fp = process.argv[3];
    if (!fp) throw new Error('缺少文件路径');
    const cfg = await themeEngine.applyLocalWallpaper(path.resolve(fp));
    log('已应用本地壁纸: ' + cfg.wallpaper.title);
    return;
  }
  if (cmd === 'install') {
    const r = apply.applyTheme({ log });
    log('主题补丁已应用 (fuse: ' + r.fuse + ')。请重启 Claude 桌面端。');
    return;
  }
  if (cmd === 'i18n') {
    const on = (process.argv[3] || '').toLowerCase() === 'on';
    const r = apply.applyI18n(on, { log });
    const cfg = config.loadConfig();
    cfg.chineseLocalization = r.enabled;
    config.saveConfig(cfg);
    log(r.enabled ? '汉化已开启，请重启 Claude' : '汉化已关闭，请重启 Claude');
    return;
  }
  if (cmd === 'reset') {
    themeEngine.resetToOriginal();
    log('已恢复原版外观（实时生效）');
    return;
  }
  if (cmd === 'restore') {
    const r = apply.restoreTheme();
    apply.clearRuntimeCaches();
    log('已还原主题（' + r.restored + ' 个文件），请重启 Claude');
    return;
  }
  if (cmd === 'restore-pristine') {
    const r = apply.restorePristine();
    apply.clearRuntimeCaches();
    log('已彻底还原官方原版（' + r.restored + ' 个文件），请重启 Claude');
    return;
  }
  if (cmd === 'studio') {
    require('./studio/server');
    return;
  }
  if (cmd === 'launch') { await apply.launchClaude(); log('已请求启动 Claude'); return; }
  console.log('未知命令: ' + cmd + '\n可用: status | list | apply-we | apply-local | install | i18n on|off | reset | restore | restore-pristine | studio | launch');
}

main().catch(e => { console.error('[claude-theme] 错误: ' + e.message); process.exit(1); });
