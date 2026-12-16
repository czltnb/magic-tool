// 渲染进程的受限桥接：只暴露复制文本功能
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayAPI', {
  copyText: (text) => ipcRenderer.send('overlay:copy-text', String(text)),
  sendAudioChunk: (chunk) => ipcRenderer.send('overlay:audio-chunk', chunk),
  reportVoiceError: (message) => ipcRenderer.send('overlay:voice-error', String(message)),
});
