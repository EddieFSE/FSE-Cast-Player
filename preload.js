const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  // Settings
  getSettings:     ()       => ipcRenderer.invoke('get-settings'),
  saveSettings:    (s)      => ipcRenderer.invoke('save-settings', s),
  // WebSocket / Control
  sendHeartbeat:   (d)      => ipcRenderer.send('send-heartbeat', d),
  logEntry:        (d)      => ipcRenderer.send('log-entry', d),
  sendToControl:   (d)      => ipcRenderer.send('send-to-control', d),
  // Local cache
  saveLocal:       (k, d)   => ipcRenderer.invoke('save-local', k, d),
  loadLocal:       (k)      => ipcRenderer.invoke('load-local', k),
  // Media
  getMediaRoot:    ()       => ipcRenderer.invoke('get-media-root'),
  listMediaFiles:  ()       => ipcRenderer.invoke('list-media-files'),
  resolveFile:     (name)   => ipcRenderer.invoke('resolve-file', name),
  chooseFolder:    ()       => ipcRenderer.invoke('choose-folder'),
  // Logs
  openLogFolder:   ()       => ipcRenderer.invoke('open-log-folder'),
  getLogDir:       ()       => ipcRenderer.invoke('get-log-dir'),
  getUserData:     ()       => ipcRenderer.invoke('get-userdata'),
  // MPV control
  mpvLoad:         (path)   => ipcRenderer.invoke('mpv-load', path),
  mpvPlay:         ()       => ipcRenderer.invoke('mpv-play'),
  mpvPause:        ()       => ipcRenderer.invoke('mpv-pause'),
  mpvSeek:         (t)      => ipcRenderer.invoke('mpv-seek', t),
  mpvVolume:       (v)      => ipcRenderer.invoke('mpv-volume', v),
  mpvStop:         ()       => ipcRenderer.invoke('mpv-stop'),
  mpvGetPos:       ()       => ipcRenderer.invoke('mpv-get-pos'),
  mpvReady:        ()       => ipcRenderer.invoke('mpv-ready'),
  mpvStart:        ()       => ipcRenderer.invoke('mpv-start'),
  mpvKill:         ()       => ipcRenderer.invoke('mpv-kill'),
  mpvExeExists:    ()       => ipcRenderer.invoke('mpv-exe-exists'),
  mpvCommand:      (cmd, args) => ipcRenderer.invoke('mpv-command', cmd, args),
  // Renderer listeners
  onCommand:        (cb)    => ipcRenderer.on('command',           (e, d) => cb(d)),
  onConnStatus:     (cb)    => ipcRenderer.on('conn-status',       (e, d) => cb(d)),
  onToggleSettings: (cb)    => ipcRenderer.on('toggle-settings',   ()     => cb()),
  onRequestHB:      (cb)    => ipcRenderer.on('request-heartbeat', ()     => cb()),
  onMpvStatus:      (cb)    => ipcRenderer.on('mpv-status',        (e, d) => cb(d)),
  onMpvEvent:       (cb)    => ipcRenderer.on('mpv-event',         (e, d) => cb(d)),
});
