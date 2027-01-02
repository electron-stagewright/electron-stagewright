import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('forgeBridge', {
  echo: (message) => ipcRenderer.invoke('forge:echo', message),
})
