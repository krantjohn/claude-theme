// Prepare dev/_test_resources: fresh COPIES of the official (pristine) app.asar / ion-dist.asar
// so the patch tests never touch the real Claude installation.
// Usage: node dev/prepare_test_resources.js
const fs = require('fs');
const path = require('path');
const patcher = require('../core/patcher');

const DIR = path.join(__dirname, '_test_resources');

function main() {
  const src = patcher.findPristineSource();
  if (!src) {
    console.error('[prepare_test_resources] 未找到官方原版备份（claude.exe.orig / app.asar.orig / ion-dist.asar.orig）。');
    console.error('  可设置环境变量 CLAUDE_THEME_PRISTINE_BACKUP 指向备份目录后重试。');
    process.exit(1);
  }
  fs.mkdirSync(DIR, { recursive: true });
  const map = [
    ['app.asar.orig', 'app.asar'],
    ['ion-dist.asar.orig', 'ion-dist.asar'],
    ['claude.exe.orig', 'claude.exe']
  ];
  for (const [from, to] of map) {
    const s = path.join(src, from);
    if (!fs.existsSync(s)) continue;
    fs.copyFileSync(s, path.join(DIR, to));
    console.log('[prepare_test_resources] ' + to + ' <- ' + s);
  }
  console.log('[prepare_test_resources] 测试副本已就绪: ' + DIR);
}

if (require.main === module) main();
module.exports = { DIR };
