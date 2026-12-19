/**
 * 预加载脚本：向界面暴露最小化的窗口控制能力。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('claudeTheme', {
  isDesktop: true,
  minimize: () => ipcRenderer.send('window-min'),
  toggleMaximize: () => ipcRenderer.send('window-max'),
  close: () => ipcRenderer.send('window-close'),
  pickLocalWallpaper: () => ipcRenderer.invoke('pick-local-wallpaper'),
  onWindowState: (cb) => { ipcRenderer.on('window-state', (_e, st) => cb(st)); }
});
