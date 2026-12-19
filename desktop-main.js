/**
 * Claude Theme 桌面应用主进程（Electron）。
 * 启动本地工作台服务（127.0.0.1:8322），并用独立窗口加载界面。
 */
const { app, BrowserWindow, shell, ipcMain, dialog, nativeTheme } = require('electron');
const path = require('path');
const { exec } = require('child_process');

const paths = require('./core/paths');
const apply = require('./core/apply');

let mainWindow = null;
let serverPort = 8322;

// 后台流程里子进程管道的偶发 EPIPE 等异常不应中断应用：记日志，继续运行
process.on('uncaughtException', (e) => {
  try { require('fs').appendFileSync(path.join(require('os').homedir(), '.claude-theme', 'error.log'), new Date().toISOString() + ' uncaught: ' + (e && e.stack || e) + '\n', 'utf8'); } catch (_) {}
});
process.on('unhandledRejection', (e) => {
  try { require('fs').appendFileSync(path.join(require('os').homedir(), '.claude-theme', 'error.log'), new Date().toISOString() + ' rejection: ' + (e && e.stack || e) + '\n', 'utf8'); } catch (_) {}
});

// Claude 的程序文件归 SYSTEM 所有，只有管理员才能修改：权限不足时请求提升，并由提升后的新实例接管。
// 用户在系统提示里选择“否”时，本实例继续以普通权限运行（写入类操作会提示权限不足）。
// 源码方式运行（npm start）时不做提升，以免在开发时反复弹出系统提示。
function isElevated() {
  try {
    require('child_process').execFileSync('net.exe', ['session'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    return true;
  } catch (_) { return false; }
}

function isPackaged() {
  return app.isPackaged && !process.env.CLAUDE_THEME_DEV;
}

/** 发起一次系统权限确认，成功（用户同意且新实例已启动）时 resolve(true)，被拒绝或出错时 resolve(false) */
function requestElevatedInstance() {
  return new Promise(resolve => {
    const ps = 'Start-Process -FilePath $env:CT_EXE -WorkingDirectory $env:CT_DIR -Verb RunAs';
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    try {
      const child = exec('powershell.exe -NoProfile -WindowStyle Hidden -Command "' + ps + '"', {
        windowsHide: true,
        env: Object.assign({}, process.env, { CT_EXE: process.execPath, CT_DIR: path.dirname(process.execPath) })
      });
      child.on('error', () => done(false));
      child.on('exit', code => done(code === 0));
    } catch (_) {
      done(false);
    }
  });
}

/** 资源目录：开发时是项目目录，打包后是 resources/app（未打成 asar，见 build.js） */
function resDir() { return paths.getAppRoot(); }

// ---------------- 窗口尺寸与位置的记忆 ----------------
// 存在 ~/.claude-theme/window-state.json，下次启动时恢复；最大化状态单独记录
function winStateFile() {
  return path.join(require('os').homedir(), '.claude-theme', 'window-state.json');
}
function loadWinState() {
  try {
    const s = JSON.parse(require('fs').readFileSync(winStateFile(), 'utf8'));
    if (s && typeof s.width === 'number' && typeof s.height === 'number') return s;
  } catch (_) {}
  return null;
}
function saveWinState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    // 最大化时不保存边界（还原后的尺寸才是用户调的），只记录 maximized 标记
    if (mainWindow.isMinimized()) return;
    const maximized = mainWindow.isMaximized();
    const b = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    require('fs').writeFileSync(winStateFile(), JSON.stringify({
      width: b.width, height: b.height, x: b.x, y: b.y, maximized
    }, null, 2), 'utf8');
  } catch (_) {}
}

function createWindow() {
  const saved = loadWinState();
  const useSaved = saved && saved.width >= 900 && saved.height >= 600;
  mainWindow = new BrowserWindow({
    width: useSaved ? saved.width : 1120,
    height: useSaved ? saved.height : 720,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#15161b',
    autoHideMenuBar: true,
    title: 'Claude Theme',
    icon: path.join(__dirname, 'build-res', 'icon.ico'),
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'desktop', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  if (useSaved && saved.maximized) mainWindow.maximize();
  else if (useSaved && typeof saved.x === 'number' && typeof saved.y === 'number') {
    // 位置只在它落在某块屏幕的可见范围内时才恢复，防止拔掉显示器后窗口消失
    const { screen } = require('electron');
    const visible = screen.getAllDisplays().some(d => {
      const a = d.workArea;
      return saved.x >= a.x - 10 && saved.y >= a.y - 10 &&
        saved.x < a.x + a.width && saved.y < a.y + a.height;
    });
    if (visible) mainWindow.setPosition(saved.x, saved.y);
  }

  mainWindow.loadURL('http://127.0.0.1:' + serverPort + '/');
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // 所有新窗口请求（外链等）交给系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // 无边框窗口上 resized/moved 事件不可靠，用通用的 resize/move（高频触发，节流后写盘）
  let saveTimer = null;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveWinState, 300);
  };
  mainWindow.on('maximized', () => { saveWinState(); sendState(); });
  mainWindow.on('unmaximized', () => { saveWinState(); sendState(); });
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('close', saveWinState);
  mainWindow.on('closed', () => { mainWindow = null; });
}

function sendState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('window-state', { maximized: mainWindow.isMaximized() });
  }
}

// ---------------- IPC：窗口控制与本地文件选择 ----------------
ipcMain.on('window-min', () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.on('window-max', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
});
ipcMain.on('window-close', () => { if (mainWindow) mainWindow.close(); });

ipcMain.handle('pick-local-wallpaper', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择本地壁纸文件',
    properties: ['openFile'],
    filters: [
      { name: '图片与视频', extensions: ['mp4', 'webm', 'mov', 'm4v', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});

// ---------------- 权限提升（在单实例锁之前进行，提升后的新实例才能顺利接管） ----------------
app.whenReady().then(async () => {
  if (isPackaged() && !isElevated() && await requestElevatedInstance()) {
    app.quit();
    return;
  }
  startApp();
});

function startApp() {
  // ---------------- 单实例：再次启动时聚焦已有窗口 ----------------
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  paths.ensureThemeDirs();
  const { server, PORT } = require('./studio/server');
  serverPort = PORT;
  server.on('error', e => {
    dialog.showMessageBox({ type: 'error', title: 'Claude Theme', message: '工作台服务启动失败', detail: '端口 ' + PORT + ' 无法监听：' + e.message + '\n\n可能有另一个 Claude Theme 正在运行，或该端口被其它程序占用。' });
    app.quit();
  });
  // 监听地址固定为 127.0.0.1，仅本机可访问
  server.listen(PORT, '127.0.0.1', () => {
    createWindow();
    if (process.env.CLAUDE_THEME_OPEN_DEVTOOLS === '1' && mainWindow) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });
}

app.on('window-all-closed', () => {
  app.quit();
});
