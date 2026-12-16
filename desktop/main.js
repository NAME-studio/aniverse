const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');

const APP_SCHEME = 'app';
const APP_HOST = 'aniverse';
const APP_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;
const APP_ROOT = path.join(__dirname, 'app');
const VIDEO_EXT = new Set(['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ts']);

let mainWindow = null;

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
]);

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (process.platform === 'win32') app.setAppUserModelId('ru.aniverse.desktop');

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}
function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
function writeConfig() {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(config, null, 2));
  } catch {}
}
let config = {};

function defaultLibraryDir() {
  return path.join(app.getPath('documents'), 'Aniverse', 'downloads');
}
function libraryDir() {
  return path.resolve(config.libraryDir || defaultLibraryDir());
}
async function ensureLibraryDir() {
  const dir = libraryDir();
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

function registerAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== APP_HOST) return new Response('Not Found', { status: 404 });
      let rel = decodeURIComponent(url.pathname || '/');
      if (rel === '/' || rel === '') rel = '/index.html';
      const target = path.normalize(path.join(APP_ROOT, rel));
      if (target !== APP_ROOT && !target.startsWith(APP_ROOT + path.sep)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      return net.fetch(pathToFileURL(target).toString());
    } catch {
      return new Response('Error', { status: 500 });
    }
  });
}

function registerIpc() {
  ipcMain.handle('app:info', async () => ({
    version: app.getVersion(),
    name: app.getName(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    libraryDir: await ensureLibraryDir(),
    userData: app.getPath('userData'),
    packaged: app.isPackaged
  }));

  ipcMain.handle('library:open', async () => {
    const dir = await ensureLibraryDir();
    const err = await shell.openPath(dir);
    return { ok: !err, error: err || '', libraryDir: dir };
  });

  ipcMain.handle('library:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите папку библиотеки Aniverse',
      defaultPath: libraryDir(),
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return { canceled: true, libraryDir: libraryDir() };
    config.libraryDir = path.resolve(result.filePaths[0]);
    writeConfig();
    await ensureLibraryDir();
    return { canceled: false, libraryDir: libraryDir() };
  });

  ipcMain.handle('library:reset', async () => {
    delete config.libraryDir;
    writeConfig();
    const dir = await ensureLibraryDir();
    return { libraryDir: dir };
  });

  ipcMain.handle('library:scan', async () => {
    const root = await ensureLibraryDir();
    const files = [];
    let dirs = 0;
    async function walk(dir, depth) {
      if (depth > 6 || files.length >= 5000) return;
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (files.length >= 5000) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          dirs++;
          await walk(full, depth + 1);
        } else if (entry.isFile() && VIDEO_EXT.has(path.extname(entry.name).toLowerCase())) {
          try {
            const st = await fsp.stat(full);
            files.push({
              name: entry.name,
              rel: path.relative(root, full),
              path: full,
              size: st.size,
              ext: path.extname(entry.name).toLowerCase()
            });
          } catch {}
        }
      }
    }
    await walk(root, 0);
    files.sort((a, b) => a.rel.localeCompare(b.rel, 'ru'));
    return { root, files, dirs };
  });

  ipcMain.handle('library:reveal', async (_event, filePath) => {
    const root = libraryDir();
    const target = path.resolve(String(filePath || ''));
    if (target !== root && !target.startsWith(root + path.sep)) return { ok: false, error: 'Путь вне библиотеки' };
    if (!fs.existsSync(target)) return { ok: false, error: 'Файл не найден' };
    shell.showItemInFolder(target);
    return { ok: true };
  });

  ipcMain.handle('shell:open-external', async (_event, url) => {
    try {
      const parsed = new URL(String(url || ''));
      if (!/^https?:$/i.test(parsed.protocol)) return { ok: false };
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
}

function createWindow() {
  const saved = config.window && typeof config.window === 'object' ? config.window : {};
  const width = Math.max(1024, Math.min(3840, Number(saved.width) || 1320));
  const height = Math.max(680, Math.min(2160, Number(saved.height) || 860));

  mainWindow = new BrowserWindow({
    width,
    height,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: '#08070f',
    title: 'Aniverse',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  const smoke = process.env.ANIVERSE_SMOKE === '1';
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (saved.maximized) mainWindow.maximize();
    if (!smoke) mainWindow.show();
  });

  if (smoke) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const result = await mainWindow.webContents.executeJavaScript(`(async() => {
          let dataOk = false;
          try {
            const r = await fetch('data/animori/anilist-to-mal.json');
            const j = await r.json();
            dataOk = Array.isArray(j.p) && j.p.length > 1000;
          } catch (e) { dataOk = 'ERR ' + e.message; }
          openSync();
          await new Promise((r) => setTimeout(r, 400));
          const block = document.querySelector('#desktopBlock');
          const out = {
            title: document.title,
            url: location.href,
            desktop: !!(window.aniverseDesktop && window.aniverseDesktop.isDesktop),
            dataOk,
            desktopBlockVisible: block ? !block.hidden : null,
            desktopInfo: document.querySelector('#desktopInfo') ? document.querySelector('#desktopInfo').textContent : '',
            libraryPath: document.querySelector('#libraryPath') ? document.querySelector('#libraryPath').textContent : '',
            apiInfo: window.aniverseDesktop ? await window.aniverseDesktop.info() : null
          };
          return out;
        })()`);
        console.log('SMOKE_RESULT ' + JSON.stringify(result));
      } catch (e) {
        console.log('SMOKE_ERROR ' + (e && e.message ? e.message : e));
      }
      app.quit();
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (/^https?:$/i.test(parsed.protocol)) shell.openExternal(parsed.toString());
    } catch {}
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${APP_SCHEME}://${APP_HOST}/`)) return;
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (/^https?:$/i.test(parsed.protocol)) shell.openExternal(parsed.toString());
    } catch {}
  });

  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (input.key === 'F5' || (input.control && !input.shift && key === 'r')) {
      event.preventDefault();
      mainWindow.webContents.reload();
      return;
    }
    if ((!app.isPackaged || process.env.ANIVERSE_DEVTOOLS) && (input.key === 'F12' || (input.control && input.shift && key === 'i'))) {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    }
  });

  mainWindow.on('close', () => {
    if (!mainWindow) return;
    const maximized = mainWindow.isMaximized();
    const bounds = maximized ? (config.window && config.window.restoreBounds) || mainWindow.getNormalBounds() : mainWindow.getBounds();
    config.window = { width: bounds.width, height: bounds.height, maximized };
    writeConfig();
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.loadURL(APP_URL);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    config = readConfig();
    registerAppProtocol();
    registerIpc();
    Menu.setApplicationMenu(null);
    await ensureLibraryDir();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
