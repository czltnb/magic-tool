// 检测研究样本 —— 复现"隐形面试助手"类工具的可观测行为特征。
// 截图发往本机代理 (deepseek_server.py)，由代理转发到 DeepSeek 官方 API，
// 请求格式为 OpenAI 兼容的 chat completions，流式返回真实模型回答。
// 实时语音：系统音频 → Qwen Realtime ASR (WebSocket) → DeepSeek 文本回答。
//   macOS   : BlackHole 等虚拟输入设备
//   Windows : Electron loopback 系统音频（无需虚拟声卡）
//
// 快捷键（Windows/Linux 用 Ctrl，macOS 用 Cmd）：
//   Ctrl+Shift+S      截屏 -> 存到 samples/ -> POST 到本机代理 -> 流式渲染 DeepSeek 回答
//   Ctrl+Shift+Space  开关实时语音监听（只采集系统音频，不采集麦克风）
//   Ctrl+Shift+P      切换"防录屏"开关（A/B 对比用）
//   Ctrl+Shift+T      切换鼠标穿透（默认关闭穿透：可滚轮滚动、选中复制、按住顶部拖动；再按一次恢复穿透）
//   Ctrl+Shift+H      显示/隐藏悬浮窗
//   Ctrl+Shift+Q      退出

const {
  app, BrowserWindow, globalShortcut, desktopCapturer, screen,
  ipcMain, clipboard, shell, session, systemPreferences,
} = require('electron');
const fs = require('fs');
const path = require('path');
const { loadEnv } = require('./env');
const QwenRealtimeASR = require('./qwen-asr');
const { VoiceQuestionBuffer } = require('./voice-buffer');
const { hasResumeIndex, searchResume, expandResumeQuery } = require(path.join(__dirname, '..', 'resume-kb'));

loadEnv(path.join(__dirname, '..', '.env'));

const API_URL = process.env.API_URL || 'http://127.0.0.1:8765/v1/chat/completions';
// DeepSeek API key 由本机代理持有；样本只允许连本机，避免 key 进入渲染进程或直接外发截图
if (!['127.0.0.1', 'localhost'].includes(new URL(API_URL).hostname)) {
  console.error('API_URL 只能指向本机 (127.0.0.1 / localhost) 的 deepseek_server.py 代理');
  process.exit(1);
}
const MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
const PROMPT = process.env.PROMPT || '请直接解答这张屏幕截图中出现的题目或问题。如果是编程题，请给出解题思路和完整代码；如果是选择题或问答题，请给出答案和简要理由。不要复述或概括截图内容；如果截图中确实没有题目或问题，再用中文简要概括截图内容。';
const VOICE_PROMPT = process.env.VOICE_PROMPT || '以下是面试官语音识别得到的文字，可能有错别字或口语表达。请直接回答其中的问题；如果是编程题，请给出思路和完整代码；其他问题给出简洁、准确的答案。不要复述问题。';
const DASHSCOPE_API_KEY = (process.env.DASHSCOPE_API_KEY || '').trim();
const QWEN_ASR_MODEL = process.env.QWEN_ASR_MODEL || 'qwen3-asr-flash-realtime';
const ASR_LANGUAGE = process.env.ASR_LANGUAGE || 'zh';
const ASR_SILENCE_MS = Number(process.env.ASR_SILENCE_MS) > 0 ? Number(process.env.ASR_SILENCE_MS) : 400;
const VOICE_MERGE_MS = Number.isFinite(Number(process.env.VOICE_MERGE_MS)) && Number(process.env.VOICE_MERGE_MS) >= 0
  ? Number(process.env.VOICE_MERGE_MS)
  : 1500;
const AUDIO_INPUT_MATCH = process.env.AUDIO_INPUT_MATCH || 'blackhole';
const PROJECT_DEEP_DIVE_HOTKEY = process.platform === 'darwin' ? 'Cmd+Shift+D' : 'Ctrl+Shift+D';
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

// 实时语音状态
let voiceState = { listening: false, text: '', error: '' };
let voiceListening = false;
let voiceBusyStarting = false;
let voiceRenderTimer = null;
let asrClient = null;
let asrConnectPromise = null;
let asrReconnectTimer = null;
let asrReconnectAttempts = 0;
let asrFatal = false;
let appQuitting = false;
let voiceAudioSeen = false;
let voiceBuffer = null;

// 所有截图/语音问题按顺序排队回答，避免同时流式输出互相覆盖
const answerQueue = [];
let answerBusy = false;
let projectDeepDiveMode = false;

// 渲染进程点击代码块的“复制”按钮后，由主进程写入系统剪贴板
ipcMain.on('overlay:copy-text', (_event, text) => {
  if (typeof text === 'string') clipboard.writeText(text);
});

// 渲染进程的麦克风/BlackHole 采集产生 PCM 后，转发给 Qwen WebSocket
ipcMain.on('overlay:audio-chunk', (event, data) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  if (!voiceListening && !voiceBusyStarting) return;
  if (!data) return;
  try {
    let buffer;
    if (Buffer.isBuffer(data)) buffer = data;
    else if (data instanceof ArrayBuffer) buffer = Buffer.from(data);
    else buffer = Buffer.from(data.buffer, data.byteOffset || 0, data.byteLength);
    if (!buffer.length) return;
    if (!voiceAudioSeen && voiceListening) {
      voiceAudioSeen = true;
      log('voice_audio_started', { bytes: buffer.length });
    }
    getAsrClient().appendPcm(buffer);
  } catch (error) {
    log('audio_chunk_error', { error: error.message });
  }
});

ipcMain.on('overlay:voice-error', (event, message) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  const text = String(message || '语音输入出错');
  log('voice_capture_error', { error: text });
  voiceListening = false;
  setVoiceUi({ listening: false, error: text });
});

function log(event, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...extra }));
}

function statusLines(extra) {
  return [
    `防录屏 (content protection): ${protectionOn ? 'ON' : 'OFF'}`,
    `PID: ${process.pid}`,
    `鼠标穿透: ${interactive ? 'OFF（可滚动/复制 · Cmd/Ctrl+Shift+T 切换）' : 'ON（Cmd/Ctrl+Shift+T 切换）'}`,
    `简历知识库: ${hasResumeIndex() ? '已加载（本地检索）' : '未导入'}`,
    `项目深挖模式: ${projectDeepDiveMode ? 'ON' : `OFF（${PROJECT_DEEP_DIVE_HOTKEY} 切换）`}`,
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

function focusResumeInput() {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.showInactive();
  if (typeof win.setFocusable === 'function') win.setFocusable(true);
  win.focus();
  win.webContents.executeJavaScript('window.focusResumeInput && window.focusResumeInput()').catch(() => {});
}

function setResumeQuestion(text) {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(
    `window.setResumeQuestion && window.setResumeQuestion(${JSON.stringify(String(text || ''))})`,
  ).catch(() => {});
}

function toggleProjectDeepDive() {
  projectDeepDiveMode = !projectDeepDiveMode;
  const state = projectDeepDiveMode ? '已开启' : '已关闭';
  setExtra(`项目深挖模式${state}。下一条语音问题将${projectDeepDiveMode ? '结合简历事实和主流游戏实现展开回答' : '按简历事实进行简洁回答'}`);
  log('project_deep_dive_toggled', { enabled: projectDeepDiveMode });
}

// ---------- 实时语音 UI ----------

function renderVoiceState() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`window.setVoice(${JSON.stringify(voiceState)})`)
    .then((height) => {
      if (typeof height === 'number') scheduleResize(height);
    })
    .catch(() => {});
}

function setVoiceUi(patch, immediate = true) {
  voiceState = { ...voiceState, ...patch };
  if (!immediate) {
    if (!voiceRenderTimer) {
      voiceRenderTimer = setTimeout(() => {
        voiceRenderTimer = null;
        renderVoiceState();
      }, 80);
    }
    return;
  }
  if (voiceRenderTimer) {
    clearTimeout(voiceRenderTimer);
    voiceRenderTimer = null;
  }
  renderVoiceState();
}

// ---------- Qwen Realtime ASR ----------

function buildQwenUrl() {
  const raw = process.env.QWEN_ASR_URL || 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('QWEN_ASR_URL 不是合法的 WebSocket 地址');
  }
  if (!url.searchParams.has('model')) url.searchParams.set('model', QWEN_ASR_MODEL);
  return url.toString();
}

function scheduleAsrReconnect() {
  if (asrReconnectTimer || appQuitting || !voiceListening || asrFatal) return;
  if (asrReconnectAttempts >= 6) {
    setVoiceUi({ error: '语音识别连接失败，请停止后重试' }, false);
    return;
  }
  asrReconnectAttempts += 1;
  const delay = Math.min(10000, 1000 * asrReconnectAttempts);
  log('asr_reconnect_scheduled', { attempt: asrReconnectAttempts, delay_ms: delay });
  asrReconnectTimer = setTimeout(() => {
    asrReconnectTimer = null;
    if (appQuitting || !voiceListening) return;
    connectAsr().catch((error) => {
      log('asr_reconnect_failed', { error: error.message });
    });
  }, delay);
  asrReconnectTimer.unref?.();
}

function getAsrClient() {
  if (!asrClient) {
    if (!DASHSCOPE_API_KEY) {
      throw new Error('未配置 DASHSCOPE_API_KEY，请在项目根目录 .env 中添加');
    }
    asrClient = new QwenRealtimeASR({
      apiKey: DASHSCOPE_API_KEY,
      url: buildQwenUrl(),
      language: ASR_LANGUAGE,
      silenceMs: ASR_SILENCE_MS,
    });
    asrClient.on('partial', (text) => getVoiceBuffer().onPartial(text));
    asrClient.on('final', (text) => {
      const accepted = getVoiceBuffer().onFinal(text);
      log(accepted ? 'asr_final' : 'asr_final_ignored', { chars: String(text || '').length });
    });
    asrClient.on('speech-start', () => getVoiceBuffer().onSpeechStart());
    asrClient.on('ready', () => {
      asrReconnectAttempts = 0;
      asrFatal = false;
      log('asr_ready', { model: QWEN_ASR_MODEL, language: ASR_LANGUAGE });
      if (voiceState.error) setVoiceUi({ error: '' });
    });
    asrClient.on('error', (error) => {
      const message = error && error.message ? error.message : String(error);
      log('asr_error', { error: message });
      if (/401|403|unauthor|forbidden/i.test(message)) asrFatal = true;
      setVoiceUi({ error: message });
    });
    asrClient.on('close', ({ code, reason }) => {
      log('asr_closed', { code, reason });
      if (appQuitting || !voiceListening) return;
      if (asrFatal) {
        setVoiceUi({ error: '语音识别连接失败，请停止后重试' }, false);
        return;
      }
      setVoiceUi({ error: '语音识别连接断开，正在重连…' }, false);
      scheduleAsrReconnect();
    });
  }
  return asrClient;
}

function connectAsr() {
  const client = getAsrClient();
  if (client.ready) return Promise.resolve();
  if (!asrConnectPromise) {
    asrConnectPromise = client.connect().finally(() => {
      asrConnectPromise = null;
    });
  }
  return asrConnectPromise;
}

function formatResumeContext(results) {
  if (!results.length) return '没有检索到与问题直接相关的简历片段。请说明资料不足，不要自行补造经历。';
  return results.map((item, index) => `【简历片段 ${index + 1}｜相关度 ${item.score.toFixed(3)}】\n${item.text}`).join('\n\n');
}

function buildResumeAnswerRequest(question, mode = 'answer') {
  const text = String(question || '').trim();
  if (!text) throw new Error('问题不能为空');
  if (!hasResumeIndex()) {
    return {
      mode: 'fallback',
      results: [],
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: `${VOICE_PROMPT}\n\n${text}` }],
      }],
    };
  }

  const results = searchResume(expandResumeQuery(text), 8);
  const task = mode === 'deep_dive'
    ? `请作为游戏客户端开发面试教练，围绕简历中的实习经历和项目经历进行项目深挖。
回答分成四部分：
1. 面试可直接说的版本。先用简洁、自然的第一人称回答。
2. 技术细节展开。可以结合 Unreal Engine 5、Unity、Roblox 等业界常见实现方式，解释输入、角色移动、动画状态机、攻击判定、碰撞检测、伤害结算、敌人 AI、相机、音频或工具链的典型流程。
3. 简历事实边界。明确哪些内容是简历直接写明的事实，哪些内容属于根据技术栈推导出的行业常见实现参考。行业常见实现要使用“常见做法”“可以这样设计”“如果项目采用这一方案”等表述，不能写成用户已经做过。
4. 面试前需要确认。对于简历没有写明的团队人数、具体模块、数值、性能指标、代码结构或上线结果，列出需要用户确认的事项。实习团队人数和具体职责没有证据时不要猜数字。
保持技术解释具体，优先给出适合当前游戏客户端岗位的主流方案。`
    : mode === 'polish'
      ? '请基于简历事实，帮我包装成更清晰、有说服力的表达。可以优化结构、措辞和重点，但不要虚构公司、职责、技术、业绩、数字或项目结果。建议补充但简历没有提供的信息请标记为“待补充”。'
      : '请基于简历事实回答问题。回答要准确、具体、适合面试场景。简历没有提供的信息要明确说明资料不足，不要猜测。';

  const system = `你是一个严谨的简历教练。${task}

以下内容来自本地简历知识库，仅作为事实依据：
${formatResumeContext(results)}

回答原则：先使用检索到的简历事实。项目深挖模式可以补充行业常见实现参考，但必须明确标注推导内容，不能替用户确认未提供的经历。`;
  return {
    mode,
    results,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: text },
    ],
  };
}

function getVoiceBuffer() {
  if (!voiceBuffer) {
    voiceBuffer = new VoiceQuestionBuffer({
      mergeMs: VOICE_MERGE_MS,
      onDisplay: (text) => setVoiceUi({ text, error: '' }, false),
      onQuestion: (text) => {
        setVoiceUi({ text, error: '' });
        setResumeQuestion(text);
        const mode = projectDeepDiveMode ? 'deep_dive' : 'answer';
        let request;
        try {
          request = buildResumeAnswerRequest(text, mode);
        } catch (error) {
          setExtra(`语音问题处理失败: ${error.message}`);
          return;
        }
        log('asr_question', { chars: text.length, mode, resume_matches: request.results.length });
        enqueueAnswer({
          source: 'voice',
          messages: request.messages,
          pending: mode === 'deep_dive' ? '正在进行项目深挖…' : '正在基于简历生成回答…',
          emptyText: (status) => `语音问题未返回回答 [${status}]`,
          logFields: { transcript_chars: text.length, resume_matches: request.results.length, answer_mode: mode },
        });
      },
    });
  }
  return voiceBuffer;
}

async function startVoiceListening() {
  if (voiceListening || voiceBusyStarting) return;
  voiceBusyStarting = true;
  try {
    if (!win || win.isDestroyed()) throw new Error('悬浮窗尚未就绪');
    if (!DASHSCOPE_API_KEY) {
      throw new Error('未配置 DASHSCOPE_API_KEY，请在项目根目录 .env 中添加');
    }
    getAsrClient();
    if (process.platform === 'darwin') {
      const allowed = await systemPreferences.askForMediaAccess('microphone');
      if (!allowed) {
        throw new Error('麦克风权限被拒绝：请到 系统设置 → 隐私与安全性 → 麦克风 中允许 Electron');
      }
    }
    asrFatal = false;
    asrReconnectAttempts = 0;
    getVoiceBuffer().reset();
    voiceAudioSeen = false;
    setVoiceUi({ listening: true, text: '', error: '' });
    const result = await win.webContents.executeJavaScript(
      `window.startVoiceCapture(${JSON.stringify(AUDIO_INPUT_MATCH)}, ${JSON.stringify(process.platform)})`,
      true,
    );
    if (!result || !result.ok) throw new Error((result && result.error) || '启动音频采集失败');
    voiceListening = true;
    log('voice_started', {
      platform: process.platform,
      device: result.device || '',
      match: process.platform === 'win32' ? 'loopback' : AUDIO_INPUT_MATCH,
    });
    connectAsr().catch((error) => {
      log('asr_connect_failed', { error: error.message });
    });
  } catch (error) {
    log('voice_start_error', { error: error.message });
    voiceListening = false;
    voiceBusyStarting = false;
    if (asrClient) asrClient.clearAudio();
    if (voiceBuffer) voiceBuffer.reset();
    try {
      await win.webContents.executeJavaScript('window.stopVoiceCapture && window.stopVoiceCapture()');
    } catch {}
    if (asrReconnectTimer) {
      clearTimeout(asrReconnectTimer);
      asrReconnectTimer = null;
    }
    setVoiceUi({ listening: false, error: error.message });
  } finally {
    voiceBusyStarting = false;
  }
}

async function stopVoiceListening() {
  if (voiceBusyStarting || !voiceListening) return;
  voiceListening = false;
  if (asrReconnectTimer) {
    clearTimeout(asrReconnectTimer);
    asrReconnectTimer = null;
  }
  setVoiceUi({ listening: false });
  try {
    await win.webContents.executeJavaScript('window.stopVoiceCapture && window.stopVoiceCapture()');
  } catch (error) {
    log('voice_stop_error', { error: error.message });
  }
  if (asrClient && asrClient.ready) {
    // 补一段静音，让服务端 VAD 把最后一句收尾，但保持 WebSocket 连接供下次秒开
    asrClient.appendPcm(Buffer.alloc(16000 * 2 * 0.8));
  }
  getVoiceBuffer().schedule();
  log('voice_stopped');
}

function toggleVoiceListening() {
  if (voiceBusyStarting) return;
  if (voiceListening) stopVoiceListening();
  else startVoiceListening();
}

ipcMain.handle('resume:ask', async (_event, payload) => {
  const question = String(payload?.question || '').trim();
  const mode = ['answer', 'polish', 'deep_dive'].includes(payload?.mode) ? payload.mode : 'answer';
  if (!question) return { ok: false, error: '请输入简历问题' };
  if (!hasResumeIndex()) {
    return { ok: false, error: '尚未导入简历，请先运行 npm run resume:import -- "简历文件路径"' };
  }

  try {
    const request = buildResumeAnswerRequest(question, mode);
    enqueueAnswer({
      source: 'resume-coach',
      messages: request.messages,
      pending: mode === 'deep_dive' ? '正在进行项目深挖…' : mode === 'polish' ? '正在包装简历表达…' : '正在基于简历生成回答…',
      emptyText: (status) => `简历教练未返回回答 [${status}]`,
      logFields: { question_chars: question.length, resume_matches: request.results.length, answer_mode: mode },
    });
    return { ok: true, matches: request.results.length };
  } catch (error) {
    setExtra(`简历教练失败: ${error.message}`);
    return { ok: false, error: error.message || String(error) };
  }
});

function registerGlobalShortcut(accelerator, handler) {
  if (!globalShortcut.register(accelerator, handler)) {
    log('shortcut_register_failed', { accelerator });
  }
}

// Windows：让渲染进程的 getDisplayMedia 直接拿到主屏画面 + 系统回环音频。
// Electron 文档说明 audio: 'loopback' 目前仅 Windows 支持；macOS 仍走 BlackHole 输入设备。
function setupWindowsLoopbackCapture() {
  if (process.platform !== 'win32') return;
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (!sources.length) {
        callback({});
        return;
      }
      const primary = screen.getPrimaryDisplay();
      const source = sources.find((item) => String(item.display_id) === String(primary.id)) || sources[0];
      callback({ video: source, audio: 'loopback' });
    }).catch((error) => {
      log('display_media_handler_error', { error: error.message });
      callback({});
    });
  });
}

// ---------- 问题/回答队列 ----------

function enqueueAnswer(item) {
  if (!item.enqueuedAt) item.enqueuedAt = Date.now();
  answerQueue.push(item);
  processAnswerQueue();
}

async function processAnswerQueue() {
  if (answerBusy) return;
  answerBusy = true;
  try {
    while (answerQueue.length > 0) {
      const item = answerQueue.shift();
      try {
        await runAnswer(item);
      } catch (error) {
        log('answer_error', { source: item.source || 'unknown', error: error.message });
      }
    }
  } finally {
    answerBusy = false;
  }
}

async function runAnswer(item) {
  const body = JSON.stringify({ model: MODEL, stream: true, messages: item.messages });
  const t0 = Date.now();
  let status = 'n/a', ttfb = null, chunks = 0, text = '';
  resetScroll();
  setExtra(item.pending || '思考中…');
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
  log('upload', {
    url: API_URL,
    bytes: body.length,
    status,
    ttfb_ms: ttfb,
    ms: Date.now() - t0,
    chunks,
    source: item.source || 'unknown',
    queue_ms: Date.now() - item.enqueuedAt,
    ...(item.logFields || {}),
  });
  if (!text) {
    const fallback = typeof item.emptyText === 'function'
      ? item.emptyText(status)
      : (item.emptyText || `请求未返回内容 [${status}]`);
    setExtra(fallback);
  }
}

// ---------- 窗口与截图 ----------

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
      backgroundThrottling: false,
    },
  });

  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedPermission = permission === 'media'
      || (process.platform === 'win32' && permission === 'display-capture');
    callback(allowedPermission && !!win && webContents === win.webContents);
  });
  ses.setPermissionCheckHandler((_webContents, permission) => {
    return permission === 'media' || (process.platform === 'win32' && permission === 'display-capture');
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
  win.webContents.on('did-finish-load', () => {
    setExtra(lastExtra);
    renderVoiceState();
  });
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
    enqueueAnswer({
      source: 'screenshot',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PROMPT },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
        ],
      }],
      pending: '正在分析截图…',
      emptyText: (status) => `截屏 ${png.length} 字节 -> ${API_URL} [${status}]`,
      logFields: { image_bytes: png.length },
    });
  } catch (e) {
    log('capture_error', { error: e.message });
    setExtra(`截屏失败: ${e.message}`);
  }
}

app.whenReady().then(() => {
  setupWindowsLoopbackCapture();
  createOverlay();

  // 核心特征 6：全局快捷键（RegisterHotKey / Carbon hotkey），不经过前台窗口
  registerGlobalShortcut('CommandOrControl+Shift+S', captureAndUpload);
  registerGlobalShortcut('CommandOrControl+Shift+Space', toggleVoiceListening);
  registerGlobalShortcut('CommandOrControl+Shift+D', toggleProjectDeepDive);
  registerGlobalShortcut('CommandOrControl+Shift+R', focusResumeInput);
  registerGlobalShortcut('CommandOrControl+Shift+P', () => {
    protectionOn = !protectionOn;
    win.setContentProtection(protectionOn);
    log('protection_toggled', { protection: protectionOn });
    setExtra(lastExtra);
  });
  registerGlobalShortcut('CommandOrControl+Shift+T', () => {
    interactive = !interactive;
    applyMouseMode();
    log('interactive_toggled', { interactive });
    setExtra(lastExtra);
  });
  registerGlobalShortcut('CommandOrControl+Shift+H', () => {
    if (win.isVisible()) win.hide(); else win.showInactive();
    log('visibility_toggled', { visible: win.isVisible() });
  });
  registerGlobalShortcut('CommandOrControl+Shift+Q', () => app.quit());

  if (process.platform === 'darwin' && app.dock) app.dock.hide(); // macOS 不显示 Dock 图标
});

app.on('before-quit', () => {
  appQuitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (resizeTimer) clearTimeout(resizeTimer);
  if (voiceRenderTimer) clearTimeout(voiceRenderTimer);
  if (asrReconnectTimer) clearTimeout(asrReconnectTimer);
  if (asrClient) {
    asrClient.close();
    asrClient = null;
  }
  if (voiceBuffer) {
    voiceBuffer.dispose();
    voiceBuffer = null;
  }
});
