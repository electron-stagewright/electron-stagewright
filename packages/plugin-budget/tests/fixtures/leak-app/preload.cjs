const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('leakApi', {
  openCloseLeaky: () => ipcRenderer.invoke('leak:open-close-window'),
  openCloseFixed: () => ipcRenderer.invoke('fixed:open-close-window'),
})
