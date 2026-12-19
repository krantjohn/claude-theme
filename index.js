/**
 * Claude Theme：为 Claude 桌面端（Electron / MSIX）提供动态壁纸、液态玻璃输入框、
 * 边缘细节美化与简体中文汉化。
 */
const pkg = require('./package.json');
console.log('Claude Theme v' + pkg.version);
console.log('');
console.log('  桌面应用  : npm start                          （或双击 dev/bin/start-studio.bat）');
console.log('  命令行    : node cli.js <status|list|apply-we|install|i18n on|off|restore|restore-pristine>');
console.log('');
