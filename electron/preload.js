const { contextBridge, ipcRenderer } = require('electron');

function getAppVersion() {
  const prefix = '--gm-market-bot-version=';
  const arg = process.argv.find((entry) => String(entry || '').startsWith(prefix));
  return arg ? arg.slice(prefix.length) : 'unknown';
}

contextBridge.exposeInMainWorld('botApi', {
  appVersion: getAppVersion(),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  getLogs: () => ipcRenderer.invoke('logs:get'),
  saveSettings: (config) => ipcRenderer.invoke('settings:save', config),
  startBot: () => ipcRenderer.invoke('bot:start'),
  stopBot: () => ipcRenderer.invoke('bot:stop'),
  applyRunningSettings: (payload) => ipcRenderer.invoke('bot:apply-running-settings', payload),
  sendSettingsToRpcLimiter: (payload) => ipcRenderer.invoke('rpc-limiter:send-settings', payload),
  getRpcLimiterStatus: () => ipcRenderer.invoke('rpc-limiter:get-status'),
  cancelOrder: (payload) => ipcRenderer.invoke('bot:cancel-order', payload),
  getRpcUsage: (day) => ipcRenderer.invoke('bot:rpc-usage', day),
  getBotStatus: (scheduled) => ipcRenderer.invoke('bot:status', scheduled === true),
  rerunAssets: (assets, signals) => ipcRenderer.invoke('bot:rerun-assets', assets, signals),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdateAndRestart: () => ipcRenderer.invoke('updates:download-and-restart'),
  onUpdateProgress: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('update-progress', wrapped);
    return () => ipcRenderer.removeListener('update-progress', wrapped);
  },
  onLog: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('bot-log', wrapped);
    return () => ipcRenderer.removeListener('bot-log', wrapped);
  },
  onStatus: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('bot-status', wrapped);
    return () => ipcRenderer.removeListener('bot-status', wrapped);
  },
});
