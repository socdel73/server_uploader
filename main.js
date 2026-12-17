const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sshArgs } = require('./transport');

const configDir = path.join(os.homedir(), '.config', 'server_uploader');
const logsDir = path.join(configDir, 'logs');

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
  const config = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
  if (!config.profiles || Array.isArray(config.profiles) || !Object.keys(config.profiles).length) throw new Error('La configuració no conté perfils.');
  for (const profile of Object.values(config.profiles)) sshArgs(profile);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const target = path.join(configDir, 'config.json');
  if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.${Date.now()}.backup`, fs.constants.COPYFILE_EXCL);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, target);
  return true;
});

ipcMain.handle('pick-items', event => dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
  properties: ['openFile', 'openDirectory', 'multiSelections'],
}));

ipcMain.handle('open-logs-folder', async () => {
  fs.mkdirSync(logsDir, { recursive: true });
  await shell.openPath(logsDir);
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
