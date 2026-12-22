// 独立重打补丁：关闭 Claude → 重新 patchAppAsar（幂等，替换旧 hook 为新版）→ 重启 Claude。
// 必须脱离 Claude 的进程树运行（WMI 启动，父进程为 WmiPrvSE.exe）。
// 路径一律以 __dirname 为准；所有准备检查在关闭 Claude 之前完成。
const fs = require('fs');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LOG = path.join(ROOT, 'repatch.log');
function log(m) {
  const line = '[' + new Date().toTimeString().slice(0, 8) + '] ' + m;
  try { fs.appendFileSync(LOG, line + '\n', 'utf8'); } catch (_) {}
  console.log(line);
}
function fail(msg) {
  log('错误: ' + msg);
  log('RESULT: FAIL');
  startClaude();
  process.exit(1);
}
function startClaude() {
  try { execFile('explorer.exe', ['shell:AppsFolder\\Claude_pzs8sxrjxfjjc!Claude'], () => {}); return true; } catch (_) { return false; }
}
function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) { break; } }
}

try { fs.writeFileSync(LOG, '=== repatch start ' + new Date().toISOString() + ' ===\n', 'utf8'); } catch (_) {}

// 0) 准备检查（不关 Claude）
let elevated = false;
try { execFileSync('net.exe', ['session'], { stdio: 'ignore' }); elevated = true; } catch (_) {}
if (!elevated) fail('没有管理员权限');
const apply = require(path.join(ROOT, 'core', 'apply'));
const patcher = require(path.join(ROOT, 'core', 'patcher'));
const info = apply.getInfo();
const targets = [info.exePath, info.appAsarPath, info.ionAsarPath];
for (const p of targets) if (!fs.existsSync(p)) fail('找不到文件: ' + p);
log('准备就绪: ' + path.basename(path.dirname(path.dirname(info.exePath))));

const claudeRunning = () => {
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq claude.exe', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    return /claude\.exe/i.test(out);
  } catch (_) { return false; }
};
const wasRunning = claudeRunning();

// 1) 关闭 Claude
log('1/4 结束 Claude（之前运行中: ' + wasRunning + '）…');
try {
  execFileSync('taskkill.exe', ['/IM', 'claude.exe', '/F', '/T'], { stdio: 'ignore', windowsHide: true, timeout: 30000 });
} catch (e) { log('    taskkill: exit ' + e.status); }
const d1 = Date.now() + 30000;
while (claudeRunning() && Date.now() < d1) sleep(400);
if (claudeRunning()) fail('Claude 进程未能结束');
log('    Claude 已退出');

// 2) 等文件可写
log('2/4 等待文件解除占用 …');
const d2 = Date.now() + 30000;
let ready = false;
while (Date.now() < d2) {
  ready = true;
  for (const p of targets) {
    let fd = null;
    try { fd = fs.openSync(p, 'r+'); } catch (_) { ready = false; }
    finally { if (fd !== null) try { fs.closeSync(fd); } catch (_) {} }
  }
  if (ready) break;
  sleep(500);
}
if (!ready) fail('Claude 的程序文件仍被占用');

// 3) 重打补丁（幂等：strip 旧 hook 后追加新版；Claude 更新后主题与汉化都要重新写入）
log('3/4 重新应用主题补丁（含头像 hook 与弹层玻璃）…');
apply.applyTheme({ log });
log('    重新应用中文汉化 …');
apply.applyI18n(true, { log });

// 4) 校验 + 重启
const asarMod = require(path.join(ROOT, 'core', 'asar_io'));
const h = asarMod.readHeader(info.appAsarPath);
const e = asarMod.getEntry(h.header, '.vite/build/mainView.js');
const s = asarMod.readEntryBuffer(info.appAsarPath, e, h.baseOffset).toString('utf8');
const okHook = s.includes('_applyAvatar') && s.includes('blur(22px');
const st = patcher.status(info);
const okI18n = st.i18nPresent && st.appI18nPresent && st.localeMapPatched;
log('4/4 校验: avatar hook=' + s.includes('_applyAvatar') + ' popover glass=' + s.includes('blur(22px') +
  ' i18n=' + st.i18nPresent + ' appI18n=' + st.appI18nPresent + ' localeMap=' + st.localeMapPatched);
if (!okHook) fail('新代码未写入补丁');
if (!okI18n) fail('汉化补丁未写入');
if (wasRunning) {
  log('重新启动 Claude …');
  startClaude();
}
log('RESULT: OK');
