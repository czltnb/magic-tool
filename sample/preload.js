// 渲染进程的受限桥接：复制文本、简历问答和语音 PCM 转发
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('overlayAPI', {
  copyText: (text) => ipcRenderer.send('overlay:copy-text', String(text)),
  askResume: (question, mode) => ipcRenderer.invoke('resume:ask', {
    question: String(question || ''),
    mode: String(mode || 'answer'),
  }),
  sendAudioChunk: (chunk) => ipcRenderer.send('overlay:audio-chunk', chunk),
  reportVoiceError: (message) => ipcRenderer.send('overlay:voice-error', String(message)),
});
