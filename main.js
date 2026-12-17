const { app, BrowserWindow, ipcMain, dialog, screen, shell } = require('electron');
const path = require('path');

const fs = require('fs');
const os = require('os');

function createWindow() {
  // Target content width: 670px (excluding body padding/margins). With current body padding (18px each side)
  // we start around 670 + 36 = 706px and then auto-fit to actual layout after load.
  const win = new BrowserWindow({
    width: 1280,
    height: 920,
    minWidth: 980,
    minHeight: 760,
    useContentSize: true,
    backgroundColor: '#f6f3ea',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.js'),
    }
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.loadFile(path.join(__dirname, 'index.html'));

  win.webContents.on('did-finish-load', async () => {
    try {
      const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;

      const { w, h } = await win.webContents.executeJavaScript(`
        ({
          w: Math.ceil(document.documentElement.scrollWidth),
          h: Math.ceil(document.documentElement.scrollHeight)
        })
      `);

      // Add a small margin; cap to available screen size
      const targetW = Math.min(w + 24, screenW);
      const targetH = Math.min(h + 24, screenH);

      win.setContentSize(targetW, targetH);
    } catch (_) {
      // ignore sizing errors
    }
  });
}

ipcMain.handle('import-config', async () => {
  const result = await dialog.showOpenDialog({ title: 'Importa la configuració dels servidors', properties: ['openFile'], filters: [{ name: 'Configuració JSON', extensions: ['json'] }] });
  if (result.canceled || !result.filePaths.length) return false;
  const raw = fs.readFileSync(result.filePaths[0], 'utf8');
  const config = JSON.parse(raw);
  if (!config.profiles || Array.isArray(config.profiles) || !Object.keys(config.profiles).length) throw new Error('La configuració no conté perfils.');
  for (const profile of Object.values(config.profiles)) require('./transport').sshArgs(profile);
  const directory = path.join(os.homedir(), '.config', 'server_uploader');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, 'config.json');
  if (fs.existsSync(target)) fs.copyFileSync(target, target + '.' + Date.now() + '.backup', fs.constants.COPYFILE_EXCL);
  const temporary = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, target);
  return true;
});

ipcMain.handle('pick-file', async () => {
  const res = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections']
  });
  return res;
});

ipcMain.handle('pick-folder', async () => {
  const res = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  return res;
});

// Backward-compatible alias (some renderer code may still call this)
ipcMain.handle('pick-directory', async () => {
  const res = await dialog.showOpenDialog({
    properties: ['openDirectory']
  });
  return res;
});

ipcMain.handle('open-logs-folder', async () => {
  const logsDir = path.join(os.homedir(), '.config', 'server_uploader', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  await shell.openPath(logsDir);
  return logsDir;
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
