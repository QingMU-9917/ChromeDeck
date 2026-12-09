const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("floatingHelper", {
  async invoke(command, args) {
    const reply = await ipcRenderer.invoke("account-workspace:floating-request", command, args);
    if (!reply.ok) throw new Error(reply.error);
    return reply.value;
  },
  onStateUpdate(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:floating-state", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:floating-state", wrapped);
  },
  onOAuthEvent(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:oauth-event", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:oauth-event", wrapped);
  },
  onAutofillEvent(listener) {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("account-workspace:autofill-event", wrapped);
    return () => ipcRenderer.removeListener("account-workspace:autofill-event", wrapped);
  },
});
