import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridge } from '../client/desktop-bridge';

const bridge: DesktopBridge = {
  connection: () => ipcRenderer.invoke('studio:connection'),
  security: () => ({ isolated: process.contextIsolated, sandboxed: process.sandboxed }),
  saveKey: key => ipcRenderer.invoke('studio:save-key', key),
  discardKey: ref => ipcRenderer.invoke('studio:discard-key', ref),
  chooseDirectory: () => ipcRenderer.invoke('studio:directory'),
  revealProject: project => ipcRenderer.invoke('studio:reveal-project', project),
  openArtifact: artifact => ipcRenderer.invoke('studio:open-artifact', artifact)
};
contextBridge.exposeInMainWorld('studio', bridge);
