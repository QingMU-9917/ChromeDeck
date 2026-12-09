const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("accountWorkspace", {
  async invoke(command, args) {
    const reply = await ipcRenderer.invoke("account-workspace:request", command, args);
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  },
  onBatchProgress(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:batch-progress", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:batch-progress", wrapped);
  },
  onOAuthEvent(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:oauth-event", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:oauth-event", wrapped);
  },
  onWorkspaceRefresh(listener) {
    const wrapped = () => listener();
    ipcRenderer.on("account-workspace:refresh", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:refresh", wrapped);
  },
  onOpenFiveSim(listener) {
    const wrapped = () => listener();
    ipcRenderer.on("account-workspace:open-fivesim", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:open-fivesim", wrapped);
  },
  onAutoOAuthEvent(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:auto-oauth-event", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:auto-oauth-event", wrapped);
  },
  onAutoQuotaStatus(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:auto-quota-status", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:auto-quota-status", wrapped);
  },
});
