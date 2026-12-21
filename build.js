/**
 * 打包脚本：把 Claude Theme 打包成独立的桌面应用（无需安装 Node.js）。
 * 用法: npm run build   或   node build.js
 *
 * 产物:
 *   dist/Claude Theme-win32-x64/
 *     Claude Theme.exe                  双击启动桌面应用（独立窗口，不依赖浏览器）
 *     resources/app/                    应用代码、界面、中文语言包（普通文件夹）
 *     （其余为 Electron 运行时文件）
 *
 * 分发时请把整个 Claude Theme-win32-x64 文件夹一起打包，exe 不能单独拿出来运行。
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'Claude Theme-win32-x64');
const ICON = path.join(ROOT, 'build-res', 'icon.ico');

let electronVersion;
try { electronVersion = require('./node_modules/electron/package.json').version; } catch (_) {}
if (!electronVersion || !fs.existsSync(path.join(ROOT, 'node_modules', '@electron', 'packager'))) {
  console.error('[build] 未找到打包工具（electron / @electron/packager），请先运行: npm install');
  process.exit(1);
}
if (!fs.existsSync(ICON)) {
  console.error('[build] 未找到图标 build-res/icon.ico，请先运行: node build-res/make-icon.js');
  process.exit(1);
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

// 只打包运行所需的文件，不带开发用的测试、工具依赖和之前的打包产物
const ignore = [
  '^/dist($|/)',
  '^/dev($|/)',
  '^/node_modules($|/)',
  '^/build-res/make-icon\\.js$',
  '^/build\\.js$',
  '^/\\.git($|/)',
  '^/package-lock\\.json$',
  // 项目目录里与程序无关的文件夹
  '^/mcu_exam($|/)',
  // 项目目录里与程序无关的文档（说明文档等）
  '^/[^/]+\\.md$',
  '^/[^/]+\\.md~$'
];

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

async function main() {
  // 直接使用编程接口：asar 必须明确为 false，这样界面和语言包才会以普通文件夹形式存在，
  // 本地服务才能按路径读取（命令行参数无法可靠地关闭它）。
  const packager = require('@electron/packager').packager;
  console.log('[build] 正在打包 Claude Theme v' + pkg.version + ' …');
  const pathsOut = await packager({
    dir: ROOT,
    name: 'Claude Theme',
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    out: DIST,
    overwrite: true,
    asar: false,
    icon: ICON,
    appVersion: pkg.version,
    buildVersion: pkg.version,
    appCopyright: 'MIT',
    win32metadata: {
      ProductName: 'Claude Theme',
      InternalName: 'ClaudeTheme',
      FileDescription: 'Claude Theme - Claude 桌面端美化与汉化',
      OriginalFilename: 'Claude Theme.exe'
      // 不在清单里强制 requireAdministrator：那样 GPU 子进程会启动失败（error_code=18）。
      // 权限提升由 desktop-main.js 在启动时请求（asInvoker + 运行时 relaunch）。
    },
    ignore
  });

  const exe = path.join(OUT, 'Claude Theme.exe');
  const ok = fs.existsSync(exe) && fs.existsSync(path.join(OUT, 'resources', 'app', 'desktop-main.js'));
  if (!ok) {
    console.error('[build] 打包失败：未生成完整的 ' + exe);
    console.error('        输出目录: ' + pathsOut.join(', '));
    process.exit(1);
  }
  console.log('[build] 完成: ' + exe);
  console.log('[build] 请保留整个文件夹 Claude Theme-win32-x64，exe 需要与它旁边的 resources 一起使用');
}

main().catch(e => {
  console.error('[build] 打包出错: ' + (e && e.message || e));
  process.exit(1);
});
