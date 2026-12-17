const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CONFIG_DIR, CONFIG_PATH, check, merge, save } = require('./config');

const logsDir = path.join(CONFIG_DIR, 'logs');

// Set by the page while uploads run: the texts to show if the window is closed.
let closeWarning = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1080,
    height: 740,
    minWidth: 760,
    minHeight: 520,
    title: 'Server Uploader',
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#12397f',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (!closeWarning) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: closeWarning.message,
      detail: closeWarning.detail,
      buttons: [closeWarning.stay, closeWarning.leave],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 0) event.preventDefault();
  });
  win.on('closed', () => { closeWarning = null; });
  win.loadFile(path.join(__dirname, 'index.html'));
}

ipcMain.on('uploads-running', (_event, warning) => { closeWarning = warning; });

ipcMain.handle('import-config', async event => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    properties: ['openFile', 'showHiddenFiles'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths.length) return false;
  const imported = check(JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8')));
  let current = null;
  try { current = check(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')), { allowEmpty: true }); } catch { /* nothing usable to keep */ }
  save(merge(current, imported));
  return Object.keys(imported.profiles);
});

ipcMain.handle('save-config', (_event, config) => save(config));

ipcMain.handle('pick-ssh-file', async event => {
  const folder = path.join(os.homedir(), '.ssh');
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    defaultPath: fs.existsSync(folder) ? folder : os.homedir(),
    properties: ['openFile', 'showHiddenFiles'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('pick-items', event => dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
  properties: ['openFile', 'openDirectory', 'multiSelections'],
}));

ipcMain.handle('pick-download-folder', async (event, last) => {
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    defaultPath: last && fs.existsSync(last) ? last : app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.on('context-menu', (event, items) => {
  Menu.buildFromTemplate(items.map(({ id, ...item }) => ({ ...item, click: () => event.sender.send('context-action', id) })))
    .popup({ window: BrowserWindow.fromWebContents(event.sender) });
});

ipcMain.on('reveal', (_event, file) => shell.showItemInFolder(file));

ipcMain.handle('open-logs-folder', async () => {
  fs.mkdirSync(logsDir, { recursive: true });
  await shell.openPath(logsDir);
});

app.whenReady().then(() => {
  // No Reload command: it would stop the transfers.
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]));
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
