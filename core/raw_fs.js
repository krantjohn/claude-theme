/**
 * 未经 Electron 拦截的文件系统模块。
 *
 * 在 Electron 中运行时，凡是路径以 .asar 结尾的文件，普通 fs 都会被重定向到
 * Electron 自己的归档，读不到磁盘上的真实文件（Claude 的 app.asar / ion-dist.asar
 * 正好中招）。操作这些归档的模块统一通过这里取得文件系统模块即可；
 * 在普通 Node.js 环境下它就是 fs。
 */
let fs = require('fs');
if (process.versions && process.versions.electron) {
  try { fs = require('original-fs'); } catch (_) {}
}
module.exports = fs;
