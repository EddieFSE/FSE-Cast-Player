const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell } = require('electron');
const path   = require('path');
const fs     = require('fs');
const net    = require('net');
const cp     = require('child_process');
const WebSocket = require('ws');

// ── Fixed install paths ────────────────────────────────────
const DATA_DIR      = 'C:\\FSE-Cast\\Player';
const LOG_DIR       = path.join(DATA_DIR, 'Logs');
const MEDIA_DIR     = 'C:\\FSE-Cast\\Media';
const SETTINGS_FILE = path.join(DATA_DIR, 'player-settings.json');
const MPV_EXE       = path.join(DATA_DIR, 'mpv.exe');   // bundled mpv binary
const MPV_PIPE      = '\\\\.\\pipe\\fse-cast-mpv';       // Windows named pipe

function ensureDirs() {
  [DATA_DIR, LOG_DIR, MEDIA_DIR].forEach(d => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });
}

let mainWindow, tray;
let ws = null, reconnectTimer = null, heartbeatTimer = null;

const DEFAULT_SETTINGS = {
  name: 'Screen 1', controlIP: '', controlPort: 9900,
  mediaRoot: MEDIA_DIR, anchorMode: 'contain', resW: 1920, resH: 1080
};
let settings = { ...DEFAULT_SETTINGS };

// ── Settings ──────────────────────────────────────────────
function loadSettings() {
  ensureDirs();
  try {
    if (fs.existsSync(SETTINGS_FILE))
      settings = { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
  } catch(e) {}
}
function saveSettings() {
  ensureDirs();
  try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch(e) {}
}

// ── Proof of play log ─────────────────────────────────────
function getLogPath() {
  ensureDirs();
  const safe = (settings.name || 'player').replace(/[^a-z0-9]/gi, '-');
  return path.join(LOG_DIR, `pop-${safe}-${new Date().toISOString().slice(0, 10)}.csv`);
}
function appendLog(entry) {
  const logPath = getLogPath();
  const header = 'Timestamp,File,Type,Playlist,Duration(s),Resolution,Trigger,Result\n';
  const row = [entry.ts, entry.file, entry.type, entry.playlist, entry.duration,
    entry.resolution, entry.trigger, entry.result]
    .map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(',') + '\n';
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, header, 'utf8');
  fs.appendFileSync(logPath, row, 'utf8');
}

// ── Local cache ───────────────────────────────────────────
function saveLocal(key, data) {
  ensureDirs();
  try { fs.writeFileSync(path.join(DATA_DIR, key + '.json'), JSON.stringify(data, null, 2)); } catch(e) {}
}
function loadLocal(key) {
  try {
    const p = path.join(DATA_DIR, key + '.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch(e) {}
  return null;
}

// ══════════════════════════════════════════════════════════
//  MPV PROCESS MANAGER
// ══════════════════════════════════════════════════════════
let mpvProc      = null;   // child_process
let mpvSocket    = null;   // net.Socket connected to pipe
let mpvReady     = false;
let mpvQueue     = [];     // commands queued before socket is ready
let mpvRequestId = 1;
let mpvCallbacks = {};     // id -> resolve/reject
let mpvBuffer    = '';     // incomplete JSON accumulation
let mpvConnTimer = null;

// State mirrored from MPV events
let mpvTimecode  = 0;
let mpvDuration  = 0;
let mpvPaused    = true;
let mpvPath      = '';     // current file path

function mpvExeExists() {
  return fs.existsSync(MPV_EXE);
}

function startMPV() {
  if (!mpvExeExists()) {
    mainWindow?.webContents.send('mpv-status', { ready: false, error: 'mpv.exe not found at ' + MPV_EXE });
    return;
  }
  if (mpvProc) killMPV();

  const args = [
    '--idle=yes',             // stay open with no file
    '--loop-file=no',
    '--no-terminal',
    '--really-quiet',
    '--no-osc',               // no on-screen controls
    '--no-input-default-bindings',
    '--keep-open=yes',        // don't quit at end of file — we handle next
    `--input-ipc-server=${MPV_PIPE}`,
    '--hwdec=auto',           // GPU hardware decode (HAP, H.265, etc.)
    '--vo=gpu',               // GPU video output
    '--gpu-api=d3d11',        // Direct3D 11 on Windows
    '--fullscreen=yes',
    '--geometry=0:0',
    '--screen=0',             // will be overridden per display if needed
    '--audio-display=no',
  ];

  try {
    mpvProc = cp.spawn(MPV_EXE, args, { detached: false, stdio: 'ignore' });
    mpvProc.on('exit', (code) => {
      mpvReady = false; mpvSocket = null; mpvProc = null;
      mainWindow?.webContents.send('mpv-status', { ready: false, error: `mpv exited (code ${code})` });
    });
    mpvProc.on('error', (err) => {
      mainWindow?.webContents.send('mpv-status', { ready: false, error: err.message });
    });
    // Give MPV a moment to create the pipe then connect
    clearTimeout(mpvConnTimer);
    mpvConnTimer = setTimeout(connectMPVSocket, 800);
  } catch(e) {
    mainWindow?.webContents.send('mpv-status', { ready: false, error: e.message });
  }
}

function connectMPVSocket(attempt = 1) {
  if (mpvSocket) { try { mpvSocket.destroy(); } catch(e) {} mpvSocket = null; }
  const sock = net.createConnection(MPV_PIPE);

  sock.on('connect', () => {
    mpvSocket = sock;
    mpvReady  = true;
    mpvBuffer = '';
    mainWindow?.webContents.send('mpv-status', { ready: true });
    // Subscribe to property changes
    mpvCommand('observe_property', [1, 'time-pos']);
    mpvCommand('observe_property', [2, 'duration']);
    mpvCommand('observe_property', [3, 'pause']);
    mpvCommand('observe_property', [4, 'path']);
    // Flush queued commands
    mpvQueue.forEach(cmd => sock.write(cmd + '\n'));
    mpvQueue = [];
  });

  sock.on('data', buf => {
    mpvBuffer += buf.toString();
    const lines = mpvBuffer.split('\n');
    mpvBuffer = lines.pop(); // last incomplete chunk
    lines.forEach(line => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        // Property change events
        if (msg.event === 'property-change') {
          if (msg.name === 'time-pos'  && msg.data != null) mpvTimecode = msg.data;
          if (msg.name === 'duration'  && msg.data != null) mpvDuration = msg.data;
          if (msg.name === 'pause')     mpvPaused  = msg.data;
          if (msg.name === 'path')      mpvPath    = msg.data || '';
        }
        // End-of-file event → tell renderer to advance
        if (msg.event === 'end-file' && msg.reason === 'eof') {
          mainWindow?.webContents.send('mpv-event', { type: 'ended' });
        }
        if (msg.event === 'end-file' && msg.reason === 'error') {
          mainWindow?.webContents.send('mpv-event', { type: 'error', error: msg.file_error || 'decode error' });
        }
        // Request callbacks
        if (msg.request_id && mpvCallbacks[msg.request_id]) {
          const { resolve, reject } = mpvCallbacks[msg.request_id];
          delete mpvCallbacks[msg.request_id];
          if (msg.error === 'success') resolve(msg.data);
          else reject(new Error(msg.error));
        }
      } catch(e) {}
    });
  });

  sock.on('error', () => {
    mpvReady = false; mpvSocket = null;
    // Retry connecting — MPV pipe may not be ready yet
    if (mpvProc && attempt < 10) {
      mpvConnTimer = setTimeout(() => connectMPVSocket(attempt + 1), 300 * attempt);
    }
  });

  sock.on('close', () => {
    mpvReady = false; mpvSocket = null;
  });
}

// Send a JSON command to MPV over the pipe
function mpvCommand(command, args = []) {
  return new Promise((resolve, reject) => {
    const id = mpvRequestId++;
    mpvCallbacks[id] = { resolve, reject };
    const msg = JSON.stringify({ command: [command, ...args], request_id: id }) + '\n';
    if (mpvReady && mpvSocket) {
      try { mpvSocket.write(msg); }
      catch(e) { mpvQueue.push(msg); }
    } else {
      mpvQueue.push(msg);
    }
    // Auto-resolve after 3s to avoid hanging promises
    setTimeout(() => {
      if (mpvCallbacks[id]) { delete mpvCallbacks[id]; resolve(null); }
    }, 3000);
  });
}

// Load and play a file in MPV
async function mpvLoadFile(filePath, pause = false) {
  const flag = pause ? 'replace' : 'replace';
  await mpvCommand('loadfile', [filePath, 'replace']);
  if (pause) await mpvCommand('set_property', ['pause', true]);
}

function killMPV() {
  mpvReady = false;
  if (mpvSocket)  { try { mpvSocket.destroy(); } catch(e) {} mpvSocket = null; }
  if (mpvProc)    { try { mpvProc.kill();       } catch(e) {} mpvProc = null; }
  clearTimeout(mpvConnTimer);
  mpvQueue = [];
}

// ── IPC: MPV control from renderer ───────────────────────
ipcMain.handle('mpv-load',    (e, filePath) => mpvLoadFile(filePath));
ipcMain.handle('mpv-play',    ()            => mpvCommand('set_property', ['pause', false]));
ipcMain.handle('mpv-pause',   ()            => mpvCommand('set_property', ['pause', true]));
ipcMain.handle('mpv-seek',    (e, t)        => mpvCommand('seek', [t, 'absolute']));
ipcMain.handle('mpv-volume',  (e, v)        => mpvCommand('set_property', ['volume', Math.round(v * 100)]));
ipcMain.handle('mpv-stop',    ()            => mpvCommand('stop'));
ipcMain.handle('mpv-get-pos', ()            => Promise.resolve({ timecode: mpvTimecode, duration: mpvDuration, paused: mpvPaused }));
ipcMain.handle('mpv-ready',   ()            => Promise.resolve(mpvReady));
ipcMain.handle('mpv-start',   ()            => { startMPV(); return true; });
ipcMain.handle('mpv-kill',    ()            => { killMPV(); return true; });
ipcMain.handle('mpv-exe-exists', ()         => mpvExeExists());
ipcMain.handle('mpv-command',    (e, cmd, args) => mpvCommand(cmd, args || []));

// ── WebSocket ─────────────────────────────────────────────
function connect() {
  if (!settings.controlIP) return;
  if (ws) { try { ws.terminate(); } catch(e) {} ws = null; }
  clearTimeout(reconnectTimer);
  try {
    ws = new WebSocket(`ws://${settings.controlIP}:${settings.controlPort}`);
    ws.on('open', () => {
      send({ type: 'register', name: settings.name, anchorMode: settings.anchorMode, mediaRoot: settings.mediaRoot, ts: Date.now() });
      mainWindow?.webContents.send('conn-status', { connected: true, ip: settings.controlIP, port: settings.controlPort });
      startHeartbeat();
      sendFileList();
    });
    ws.on('message', data => {
      try { mainWindow?.webContents.send('command', JSON.parse(data.toString())); } catch(e) {}
    });
    ws.on('close', () => {
      mainWindow?.webContents.send('conn-status', { connected: false });
      clearInterval(heartbeatTimer);
      reconnectTimer = setTimeout(connect, 3000);
    });
    ws.on('error', () => {
      clearInterval(heartbeatTimer);
      reconnectTimer = setTimeout(connect, 3000);
    });
  } catch(e) {
    reconnectTimer = setTimeout(connect, 3000);
  }
}

function send(data) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function startHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    mainWindow?.webContents.send('request-heartbeat');
  }, 2000);
}

function sendFileList() {
  const root = settings.mediaRoot || MEDIA_DIR;
  if (!fs.existsSync(root)) return;
  try {
    const files = fs.readdirSync(root)
      .filter(f => /\.(mp4|mov|webm|avi|mkv|jpg|jpeg|png|gif|hap)$/i.test(f));
    send({ type: 'file-list', name: settings.name, files, mediaRoot: root });
  } catch(e) {}
}

// ── IPC: General ──────────────────────────────────────────
ipcMain.handle('get-settings',    ()       => settings);
ipcMain.handle('save-settings',   (e, s)  => {
  const prevIP   = settings.controlIP;
  const prevPort = settings.controlPort;
  settings = { ...settings, ...s };
  if (!settings.mediaRoot) settings.mediaRoot = MEDIA_DIR;
  saveSettings();
  tray?.setToolTip('FSE-Cast // Player — ' + settings.name);
  if (settings.controlIP !== prevIP || settings.controlPort !== prevPort) connect();
  return true;
});
ipcMain.on('send-heartbeat',       (e, d)    => send(d));
ipcMain.on('log-entry',            (e, d)    => { appendLog(d); send({ type: 'pop', entry: d }); });
ipcMain.on('send-to-control',      (e, d)    => send(d));
ipcMain.handle('save-local',       (e, k, d) => { saveLocal(k, d); return true; });
ipcMain.handle('load-local',       (e, k)    => loadLocal(k));
ipcMain.handle('get-media-root',   ()        => settings.mediaRoot || MEDIA_DIR);
ipcMain.handle('list-media-files', ()        => {
  const root = settings.mediaRoot || MEDIA_DIR;
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root)
    .filter(f => /\.(mp4|mov|webm|avi|mkv|jpg|jpeg|png|gif|hap)$/i.test(f));
});
ipcMain.handle('resolve-file',    (e, name)  => {
  const root = settings.mediaRoot || MEDIA_DIR;
  const full = path.join(root, name);
  // Return raw Windows path for MPV, prefixed flag for renderer
  return fs.existsSync(full) ? { webPath: 'file:///' + full.replace(/\\/g, '/'), fsPath: full } : null;
});
ipcMain.handle('choose-folder',   async ()   => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  return filePaths[0] || null;
});
ipcMain.handle('open-log-folder', ()         => shell.openPath(LOG_DIR));
ipcMain.handle('get-log-dir',     ()         => LOG_DIR);
ipcMain.handle('get-userdata',    ()         => DATA_DIR);

// ── Window ────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1920, height: 1080,
    frame: false, fullscreen: true,
    backgroundColor: '#000000',
    transparent: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, webSecurity: false
    }
  });
  mainWindow.loadFile('player.html');
  mainWindow.on('closed', () => { mainWindow = null; killMPV(); });
  mainWindow.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F2')
      mainWindow.webContents.send('toggle-settings');
  });
}

function createTray() {
  tray = new Tray(path.join(__dirname, 'icon.png'));
  tray.setToolTip('FSE-Cast // Player — ' + settings.name);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'FSE-Cast // Player', enabled: false },
    { label: settings.name, enabled: false },
    { type: 'separator' },
    { label: 'Settings  (F2)', click: () => mainWindow?.webContents.send('toggle-settings') },
    { label: 'Open Media Folder  (C:\\FSE-Cast\\Media)', click: () => shell.openPath(MEDIA_DIR) },
    { label: 'Open Logs Folder   (C:\\FSE-Cast\\Player\\Logs)', click: () => shell.openPath(LOG_DIR) },
    { label: 'Open Data Folder   (C:\\FSE-Cast\\Player)', click: () => shell.openPath(DATA_DIR) },
    { type: 'separator' },
    { label: 'Quit FSE-Cast // Player', click: () => app.quit() }
  ]));
  tray.on('double-click', () => mainWindow?.webContents.send('toggle-settings'));
}

app.whenReady().then(() => {
  ensureDirs();
  loadSettings();
  createWindow();
  createTray();
  if (settings.controlIP) connect();
  // Start MPV immediately if exe exists
  startMPV();
});
app.on('window-all-closed', () => {});
app.on('before-quit', () => {
  clearInterval(heartbeatTimer);
  clearTimeout(reconnectTimer);
  killMPV();
});
