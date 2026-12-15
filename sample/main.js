// 检测研究样本 —— 复现"隐形面试助手"类工具的可观测行为特征。
// 截图发往本机代理 (deepseek_server.py)，由代理转发到 DeepSeek 官方 API，
// 请求格式为 OpenAI 兼容的 chat completions，流式返回真实模型回答。
//
// 快捷键（Windows/Linux 用 Ctrl，macOS 用 Cmd）：
//   Ctrl+Shift+S  截屏 -> 存到 samples/ -> POST 到本机代理 -> 流式渲染 DeepSeek 回答
//   Ctrl+Shift+P  切换"防录屏"开关（A/B 对比用）
//   Ctrl+Shift+T  切换鼠标穿透（默认关闭穿透：可滚轮滚动、选中复制、按住顶部拖动；再按一次恢复穿透）
//   Ctrl+Shift+H  显示/隐藏悬浮窗
//   Ctrl+Shift+Q  退出

const {
  app, BrowserWindow, globalShortcut, desktopCapturer, screen,
  ipcMain, clipboard, shell,
} = require('electron');
const fs = require('fs');
const path = require('path');

const API_URL = process.env.API_URL || 'http://127.0.0.1:8765/v1/chat/completions';
// DeepSeek API key 由本机代理持有；样本只允许连本机，避免 key 进入渲染进程或直接外发截图
if (!['127.0.0.1', 'localhost'].includes(new URL(API_URL).hostname)) {
  console.error('API_URL 只能指向本机 (127.0.0.1 / localhost) 的 deepseek_server.py 代理');
  process.exit(1);
}
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
const PROMPT = process.env.PROMPT || '请直接解答这张屏幕截图中出现的题目或问题。如果是编程题，请给出解题思路和完整代码；如果是选择题或问答题，请给出答案和简要理由。不要复述或概括截图内容；如果截图中确实没有题目或问题，再用中文简要概括截图内容。';
const SAMPLES_DIR = path.join(__dirname, 'samples');

let win = null;
let protectionOn = true;
// 默认允许鼠标交互，方便滚动回答和拖动窗口；按 Ctrl/Cmd+Shift+T 可切回穿透模式
let interactive = true;
let lastExtra = '等待快捷键…';
let resizeTimer = null;
let pendingHeight = 0;
const OVERLAY_WIDTH = 560;
const OVERLAY_TOP_GAP = 20;
const OVERLAY_MARGIN = 20;

// 渲染进程点击代码块的“复制”按钮后，由主进程写入系统剪贴板
ipcMain.on('overlay:copy-text', (_event, text) => {
  if (typeof text === 'string') clipboard.writeText(text);
});

function log(event, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...extra }));
}

function statusLines(extra) {
  return [
    `防录屏 (content protection): ${protectionOn ? 'ON' : 'OFF'}`,
    `PID: ${process.pid}`,
    `鼠标穿透: ${interactive ? 'OFF（可滚动/复制 · Cmd/Ctrl+Shift+T 切换）' : 'ON（Cmd/Ctrl+Shift+T 切换）'}`,
    extra || '等待快捷键…',
  ];
}

function setStatus(lines) {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`window.setStatus(${JSON.stringify(lines)})`)
    .then((height) => {
      if (typeof height === 'number') scheduleResize(height);
    })
    .catch(() => {});
}

function setExtra(extra) {
  lastExtra = extra;
  setStatus(statusLines(extra));
}

function scheduleResize(height) {
  pendingHeight = height;
  if (resizeTimer) return;
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    const work = screen.getDisplayMatching(bounds).workArea;
    // 以窗口当前位置为基准，拖动后也不会长出屏幕底部
    const maxHeight = Math.max(160, work.y + work.height - OVERLAY_MARGIN - bounds.y);
    const target = Math.min(maxHeight, Math.max(160, Math.ceil(pendingHeight)));
    const [w, h] = win.getSize();
    if (h !== target) win.setSize(w, target, false);
  }, 80);
}

function applyMouseMode() {
  if (!win || win.isDestroyed()) return;
  win.setIgnoreMouseEvents(!interactive, { forward: true });
  if (process.platform !== 'linux' && typeof win.setFocusable === 'function') {
    if (!interactive && win.isVisible()) win.blur();
    win.setFocusable(interactive);
  }
}

function resetScroll() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript('window.resetScroll && window.resetScroll()').catch(() => {});
}

function createOverlay() {
  const work = screen.getPrimaryDisplay().workArea;

  win = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: 260,
    x: work.x + work.width - OVERLAY_WIDTH - OVERLAY_MARGIN,
    y: work.y + OVERLAY_TOP_GAP,
    frame: false,            // 无边框
    transparent: true,       // 透明背景 -> Windows 上为 WS_EX_LAYERED
    resizable: false,
    skipTaskbar: true,       // 不进任务栏 -> WS_EX_TOOLWINDOW
    focusable: false,        // 不抢焦点 -> WS_EX_NOACTIVATE，避免触发浏览器 blur 检测
    hasShadow: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // 核心特征 1：从屏幕采集中排除
  //   Windows -> SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)
  //   macOS   -> NSWindow.sharingType = NSWindowSharingNone
  win.setContentProtection(protectionOn);

  // 核心特征 2：最高层级置顶
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  // 核心特征 3：鼠标穿透 -> WS_EX_TRANSPARENT
  // 为方便滚动查看回答，默认关闭穿透；Ctrl/Cmd+Shift+T 可开启穿透做检测对比
  applyMouseMode();

  win.loadFile('overlay.html');
  // 回答里的链接用系统浏览器打开，不让悬浮窗自己跳走
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('did-finish-load', () => setExtra(lastExtra));
  log('overlay_created', { protection: protectionOn });
}

async function captureAndUpload() {
  try {
    const d = screen.getPrimaryDisplay();
    const size = {
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
    };
    // 核心特征 4：调用系统屏幕采集 API
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    if (!sources.length) throw new Error('no screen source (检查录屏权限)');
    const png = sources[0].thumbnail.toPNG();

    fs.mkdirSync(SAMPLES_DIR, { recursive: true });
    const file = path.join(SAMPLES_DIR, `cap_${Date.now()}.png`);
    fs.writeFileSync(file, png);
    log('screenshot', { file, bytes: png.length });

    // 核心特征 5：截屏后立即外发大体积图片（发往本机代理，由代理转发大模型 API），并流式接收响应
    const body = JSON.stringify({
      model: MODEL,
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PROMPT },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
        ],
      }],
    });
    const t0 = Date.now();
    let status = 'n/a', ttfb = null, chunks = 0, text = '';
    resetScroll();
    setExtra('正在分析截图…');
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sample': 'overlay-detection-lab' },
        body,
      });
      status = res.status;
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        let detail = errBody.slice(0, 300);
        try {
          const err = JSON.parse(errBody);
          detail = err.error?.message || err.message || detail;
        } catch {}
        throw new Error(`HTTP ${res.status}: ${detail}`);
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        // 非流式兜底
        const data = await res.json();
        if (ttfb === null) ttfb = Date.now() - t0;
        chunks = 1;
        text = data?.choices?.[0]?.message?.content || '';
        setExtra(text || `响应无内容: ${JSON.stringify(data).slice(0, 300)}`);
      } else {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (ttfb === null) ttfb = Date.now() - t0;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trimStart();
            if (data === '[DONE]') continue;
            try {
              const delta = JSON.parse(data).choices?.[0]?.delta || {};
              text += delta.content || '';
              chunks++;
            } catch {}
          }
          setExtra(text || '思考中…'); // 特征 7：悬浮窗随流式分片高频刷新
        }
      }
    } catch (e) {
      status = `error: ${e.message}`;
    }
    log('upload', { url: API_URL, bytes: body.length, status, ttfb_ms: ttfb, ms: Date.now() - t0, chunks });
    if (!text) setExtra(`截屏 ${png.length} 字节 -> ${API_URL} [${status}]`);
  } catch (e) {
    log('capture_error', { error: e.message });
    setExtra(`截屏失败: ${e.message}`);
  }
}

app.whenReady().then(() => {
  createOverlay();

  // 核心特征 6：全局快捷键（RegisterHotKey / Carbon hotkey），不经过前台窗口
  globalShortcut.register('CommandOrControl+Shift+S', captureAndUpload);
  globalShortcut.register('CommandOrControl+Shift+P', () => {
    protectionOn = !protectionOn;
    win.setContentProtection(protectionOn);
    log('protection_toggled', { protection: protectionOn });
    setExtra(lastExtra);
  });
  globalShortcut.register('CommandOrControl+Shift+T', () => {
    interactive = !interactive;
    applyMouseMode();
    log('interactive_toggled', { interactive });
    setExtra(lastExtra);
  });
  globalShortcut.register('CommandOrControl+Shift+H', () => {
    if (win.isVisible()) win.hide(); else win.showInactive();
    log('visibility_toggled', { visible: win.isVisible() });
  });
  globalShortcut.register('CommandOrControl+Shift+Q', () => app.quit());

  if (process.platform === 'darwin' && app.dock) app.dock.hide(); // macOS 不显示 Dock 图标
});

app.on('will-quit', () => globalShortcut.unregisterAll());
