/**
 * 主题引擎：壁纸应用、配置保存、媒体目录同步。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const paths = require('./paths');
const config = require('./config');

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);

function getWeBridge() { return require('./wallpaper_engine_bridge'); }

function copyMedia(srcPath, slotName, ext) {
  paths.ensureThemeDirs();
  const dstName = `${slotName}_wallpaper${ext}`;
  const dst = path.join(paths.WALLPAPERS_DIR, dstName);
  // remove old alternate extensions for this slot
  for (const e of [...VIDEO_EXTS, ...IMAGE_EXTS]) {
    if (e === ext) continue;
    const old = path.join(paths.WALLPAPERS_DIR, `${slotName}_wallpaper${e}`);
    try { if (fs.existsSync(old)) fs.unlinkSync(old); } catch (_) {}
  }
  if (path.resolve(srcPath) !== path.resolve(dst)) fs.copyFileSync(srcPath, dst);
  return dstName;
}

function isUsablePoster(imgPath) {
  if (!imgPath || !fs.existsSync(imgPath)) return false;
  if (/\.gif$/i.test(imgPath)) return false;
  try {
    const st = fs.statSync(imgPath);
    return st.size > 40 * 1024;
  } catch (_) { return false; }
}

function findPosterForVideo(videoPath, previewPath) {
  const candidates = [];
  if (previewPath) candidates.push(previewPath);
  const d3dPoster = videoPath.replace(/\.(mp4|webm|mov|m4v)$/i, '_poster.jpg');
  candidates.push(d3dPoster);
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath, path.extname(videoPath));
  candidates.push(path.join(dir, base + '.jpg'), path.join(dir, base + '.png'));
  candidates.push(path.join(dir, 'preview.jpg'), path.join(dir, 'preview.png'));
  for (const c of candidates) {
    if (isUsablePoster(c)) return c;
  }
  return null;
}

function detectVideoCodec(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    const readSize = Math.min(stat.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, 0);
    fs.closeSync(fd);
    if (buf.includes(Buffer.from('avc1')) || buf.includes(Buffer.from('avc3'))) return { codec: 'h264', supported: true };
    if (buf.includes(Buffer.from('vp09'))) return { codec: 'vp9', supported: true };
    if (buf.includes(Buffer.from('av01'))) return { codec: 'av1', supported: true };
    if (buf.includes(Buffer.from('hvc1')) || buf.includes(Buffer.from('hev1'))) return { codec: 'hevc', supported: false };
    return { codec: 'unknown', supported: true };
  } catch (e) { return { codec: 'unknown', supported: true }; }
}

/**
 * 把任意本地文件或创意工坊条目应用为壁纸。
 * item: { path } 本地文件，或 { weId } 创意工坊条目（走 ensureWorkshopMediaFile 解包）
 */
async function applyWallpaper(item, options = {}) {
  paths.ensureThemeDirs();
  let srcPath = item.path;
  let previewPath = item.previewPath || null;

  if (!srcPath && item.weId) {
    const bridge = getWeBridge();
    const list = bridge.scanWorkshopWallpapers({ refresh: false });
    const hit = list.find(w => w.id === String(item.weId)) || bridge.getWallpaperById(String(item.weId), list);
    if (!hit) throw new Error('未找到创意工坊壁纸: ' + item.weId);
    srcPath = hit.mediaPath;
    previewPath = hit.previewPath;
    if (hit.isPkgBacked && !fs.existsSync(srcPath)) {
      srcPath = await bridge.ensureWorkshopMediaFile(srcPath);
    }
  }
  if (!srcPath || !fs.existsSync(srcPath)) throw new Error('壁纸文件不存在: ' + srcPath);

  const ext = path.extname(srcPath).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const isImage = IMAGE_EXTS.has(ext);
  if (!isVideo && !isImage) throw new Error('不支持的壁纸格式: ' + ext);

  const file = copyMedia(srcPath, 'left', ext);
  const cfg = config.loadConfig();

  let poster = null;
  if (isVideo) {
    const found = findPosterForVideo(srcPath, previewPath);
    if (found) {
      const pExt = path.extname(found).toLowerCase();
      poster = `left_poster${pExt}`;
      const pDst = path.join(paths.WALLPAPERS_DIR, poster);
      if (path.resolve(found) !== path.resolve(pDst)) fs.copyFileSync(found, pDst);
    }
  }

  cfg.isOriginal = false;
  cfg.wallpaper = Object.assign({}, cfg.wallpaper, {
    file,
    type: isVideo ? 'video' : 'image',
    version: Date.now(),
    position: options.position || cfg.wallpaper.position || '50% 50%',
    darkMaskOpacity: options.darkMaskOpacity != null ? options.darkMaskOpacity : (cfg.wallpaper.darkMaskOpacity != null ? cfg.wallpaper.darkMaskOpacity : 35)
  });
  if (item.weId) {
    cfg.wallpaper.weId = String(item.weId);
    if (item.title) cfg.wallpaper.title = item.title;
  } else {
    delete cfg.wallpaper.weId;
    cfg.wallpaper.title = path.basename(srcPath);
  }
  if (poster) cfg.wallpaper.poster = poster; else delete cfg.wallpaper.poster;
  return config.saveConfig(cfg);
}

function setOptions(patch) {
  const cfg = config.loadConfig();
  for (const k of ['liquidGlass', 'transparentSidebar', 'transparentHeader', 'chineseLocalization']) {
    if (patch[k] !== undefined) cfg[k] = !!patch[k];
  }
  if (patch.isOriginal !== undefined) cfg.isOriginal = !!patch.isOriginal;
  if (patch.customAvatar !== undefined) {
    // 空字符串 = 恢复默认；否则是 wallpapers 目录里的文件名
    cfg.customAvatar = patch.customAvatar ? path.basename(String(patch.customAvatar)).slice(0, 120) : '';
  }
  if (patch.wallpaper && typeof patch.wallpaper === 'object') {
    const wpPatch = Object.assign({}, patch.wallpaper);
    if (wpPatch.darkMaskOpacity != null) wpPatch.darkMaskOpacity = Math.max(0, Math.min(90, parseInt(wpPatch.darkMaskOpacity, 10) || 0));
    if (wpPatch.position != null) wpPatch.position = String(wpPatch.position).slice(0, 60);
    cfg.wallpaper = Object.assign({}, cfg.wallpaper, wpPatch);
  }
  return config.saveConfig(cfg);
}

/** 设置自定义头像：把所选图片复制到 wallpapers 目录并写入配置；传 null 清除 */
function setCustomAvatar(filePath) {
  const cfg = config.loadConfig();
  if (!filePath) {
    cfg.customAvatar = '';
    return config.saveConfig(cfg);
  }
  if (!fs.existsSync(filePath)) throw new Error('图片文件不存在: ' + filePath);
  const ext = path.extname(filePath).toLowerCase() || '.png';
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) throw new Error('不支持的图片格式');
  paths.ensureThemeDirs();
  const name = 'avatar' + ext;
  fs.copyFileSync(filePath, path.join(paths.WALLPAPERS_DIR, name));
  cfg.customAvatar = name;
  return config.saveConfig(cfg);
}

/** 把任意本地图片/视频设为壁纸（不走 Wallpaper Engine） */
async function applyLocalWallpaper(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('壁纸文件不存在: ' + filePath);
  return applyWallpaper({ path: filePath }, options);
}

function resetToOriginal() {
  const cfg = config.loadConfig();
  cfg.isOriginal = true;
  return config.saveConfig(cfg);
}

/**
 * 当前壁纸的静态预览图：图片壁纸返回自身；视频壁纸返回配套的海报图。
 * 壁纸目录中的命名约定：<槽位>_wallpaper.<扩展名> 与 <槽位>_poster.<扩展名>
 * 没有可用图片时返回 null。
 */
function getCurrentWallpaperPreview() {
  const cfg = config.loadConfig();
  const w = (cfg && cfg.wallpaper) || {};
  if (!w.file || cfg.isOriginal) return null;
  const file = String(w.file);
  const isVideo = w.type === 'video' || VIDEO_EXTS.has(path.extname(file).toLowerCase());
  if (!isVideo) {
    const full = path.join(paths.WALLPAPERS_DIR, path.basename(file));
    try { if (fs.statSync(full).isFile()) return full; } catch (_) {}
    return null;
  }
  // 视频壁纸：left_wallpaper.mp4 -> left_poster.jpg / .png
  const slot = /^(\w+?)_wallpaper\.[^.]+$/i.exec(file);
  const candidates = [];
  if (slot) {
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) candidates.push(`${slot[1]}_poster${ext}`);
  }
  for (const c of candidates) {
    const full = path.join(paths.WALLPAPERS_DIR, c);
    try { if (fs.statSync(full).isFile()) return full; } catch (_) {}
  }
  return null;
}

module.exports = {
  applyWallpaper,
  applyLocalWallpaper,
  setOptions,
  setCustomAvatar,
  resetToOriginal,
  getCurrentWallpaperPreview,
  detectVideoCodec,
  findPosterForVideo,
  VIDEO_EXTS,
  IMAGE_EXTS
};
