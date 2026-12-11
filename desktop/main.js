// MaMaDoX TvPlayer for Windows: one window showing the player interface, served by the
// local helper in server.js.
'use strict';
const { app, BrowserWindow, session, shell, Menu, safeStorage } = require('electron');
const crypto = require('crypto');
const path = require('path');
const server = require('./server');
const sync = require('./sync');
const ai = require('./ai');

// AI subtitles start sound processing from a click in the player; allow it without a gesture too
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null;

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const secret = crypto.randomBytes(24).toString('hex');
  const protect = safeStorage.isEncryptionAvailable() ? { encrypt: (t) => safeStorage.encryptString(t), decrypt: (b) => safeStorage.decryptString(b) } : null;
  const port = await server.start({
    secret,
    ai: ai.create({ data: app.getPath('userData'), protect }),
    www: path.join(__dirname, 'www'),
    data: app.getPath('userData'),
    version: app.getVersion(),
    onExit: () => app.quit(),
    onMode: (m) => win && win.setFullScreen(m === 'landscape'),
    onOpenUrl: (u) => /^https?:/.test(u) && shell.openExternal(u),
  });
  // Streams are played by the page itself: send the playlist's identity with them.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*'] }, (d, cb) => {
    if (!/^http:\/\/127\.0\.0\.1:/.test(d.url)) d.requestHeaders['User-Agent'] = sync.opts.ua || sync.DEFAULT_UA;
    cb({ requestHeaders: d.requestHeaders });
  });
  session.defaultSession.setCertificateVerifyProc((req, cb) => cb(sync.opts.trustAll ? 0 : -3));
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: '#0E1B2C',
    title: 'MaMaDoX TvPlayer',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { webSecurity: false, contextIsolation: true, backgroundThrottling: false },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
    if (input.type === 'keyDown' && input.key === 'F12' && input.control) win.webContents.openDevTools({ mode: 'detach' });
  });
  win.loadURL(`http://127.0.0.1:${port}/?s=${secret}`);
});

app.on('window-all-closed', () => app.quit());
