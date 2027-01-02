import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('api', {
  ping: (label) => ipcRenderer.invoke('app:ping', label),
})
