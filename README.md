# 隐形悬浮窗检测实验室

用于研究"隐形面试助手"（Interview Coder / Cluely 类）的检测方法。
`sample/` 是一个**只复现可观测特征**的样本；`detector/` 是两个平台的检测脚本。

> 注意：样本会把整屏截图通过本机代理发送到 DeepSeek 官方 API；实时语音模式下会把采集到的系统音频
> 发送到阿里云百炼 Qwen Realtime ASR。所有 API key 只保存在本机进程或项目根目录的 `.env` 中，
> 不会进入 Electron 渲染进程，也不会写进日志。

## 目录

```
sample/            Electron 样本（被检测对象）
  main.js          复现 6 类特征，每处都有注释
  overlay.html
  preload.js       渲染进程的复制文本、简历问答和语音桥接
  qwen-asr.js      Qwen Realtime ASR WebSocket 客户端
  voice-buffer.js  合并相邻 ASR final，等真正说完再提问
  pcm-worklet.js   16k PCM 采集 AudioWorklet
  env.js           读取项目根目录 .env
  vendor/          markdown-it、highlight.js（本地化，离线渲染/高亮）
deepseek_server.py 本机代理：把 OpenAI 兼容请求转发到 DeepSeek 官方 API（SSE 流式），需自备 API key
start.js           一键启动器：启动代理 + Electron，退出时清理
start.command      macOS 双击入口
detector/
  detect_windows.py   GetWindowDisplayAffinity + 扩展窗口样式 + 进程特征
  detect_macos.py     CGWindowList sharingState + 窗口层级
```

## 样本复现的特征

| # | 特征 | Windows 表现 | macOS 表现 |
|---|------|-------------|-----------|
| 1 | 从采集中排除 | `WDA_EXCLUDEFROMCAPTURE` (0x11) | `sharingType = none` |
| 2 | 最高层置顶 | `WS_EX_TOPMOST` | 窗口层级 > normal |
| 3 | 鼠标穿透 | `WS_EX_TRANSPARENT` + `WS_EX_LAYERED` | `ignoresMouseEvents` |
| 4 | 不抢焦点、不进任务栏 | `WS_EX_NOACTIVATE` / `WS_EX_TOOLWINDOW` | 隐藏 Dock 图标 |
| 5 | 全局快捷键 | `RegisterHotKey` | Carbon hotkey |
| 6 | 截屏后立即外发大图 | 屏幕采集 API + HTTPS POST | ScreenCaptureKit + POST |
| 7 | 流式响应 + 悬浮窗高频刷新 | SSE 长连接，窗口内容逐片更新 | 同左 |

> 为方便滚动查看回答，样本默认关闭鼠标穿透；按 `Ctrl+Shift+T`（macOS 为 `Cmd+Shift+T`）开启穿透后，
> 窗口恢复为特征 3 的鼠标穿透状态，可用于检测/对比实验。

> 实时语音：采集系统音频（macOS 通过 BlackHole，Windows 通过 Electron loopback） → Qwen Realtime ASR → DeepSeek 回答；
> 只采集对方声音，不采集麦克风。

## 运行

需要 Node.js 18+ 和 Python 3.9+。

### 一键启动（推荐）

先把 DeepSeek API key 写进项目根目录的 `.env`（`DEEPSEEK_API_KEY=sk-...`，已在 `.gitignore` 中忽略），
也可以直接 `export DEEPSEEK_API_KEY=...`。如果要使用实时语音，还需要在同一文件中加入
`DASHSCOPE_API_KEY=...`（阿里云百炼）。macOS 还需要配置 BlackHole，Windows 无需额外声卡（见下文“实时语音”）。
然后在项目根目录执行：

```bash
cd overlay-detection-lab
npm start
```

macOS 也可以直接双击项目根目录的 `start.command`。启动器会自动：

- 检查 `.env` / key 和 Python；
- 启动 `deepseek_server.py`（如果 8765 已有本代理会复用，端口被占用会自动换一个空闲端口）；
- 等代理就绪后启动 Electron 悬浮窗；
- 悬浮窗退出（`Cmd+Shift+Q`）或按 `Ctrl+C` 时，自动关闭它启动的代理；
- `sample/node_modules` 缺少依赖时自动执行 `npm install`。

Windows 下在项目根目录执行 `npm start` 即可（需要 Windows 10 2004 及以上版本才能使用系统音频 loopback）。

### 实时语音（Qwen，macOS / Windows）

实时语音链路只采集系统音频（不采集麦克风）。两个平台的采集方式不同：

- **macOS**：通过 BlackHole 虚拟输入设备采集系统声音；
- **Windows**：通过 Electron 自带的系统音频 loopback 采集，不需要安装虚拟声卡。

```text
腾讯会议 / Zoom / 飞书的声音
   → macOS: BlackHole 2ch（系统输出侧虚拟设备）
   → Windows: Electron loopback（默认输出设备的系统声音）
   → 悬浮窗渲染进程采集 16k PCM
   → Qwen Realtime ASR（WebSocket，partial/final）
   → DeepSeek（纯文本问答）
   → 悬浮窗显示回答
```

准备：

1. 到阿里云百炼控制台创建 DashScope API Key，并确认可以调用 `qwen3-asr-flash-realtime`。
2. 写入项目根目录 `.env`：

```bash
DASHSCOPE_API_KEY=sk-...
```

3. **仅 macOS**：安装并配置 BlackHole：

```bash
brew install blackhole-2ch
```

   打开“音频 MIDI 设置”，左下角 `+` → “创建多输出设备”，同时勾选你的耳机/扬声器和 `BlackHole 2ch`，
   主设备选耳机/扬声器，并给 `BlackHole 2ch` 勾选“漂移校正”。再打开 系统设置 → 声音 → 输出，
   选择这个多输出设备；在会议软件中扬声器保持“系统默认”，麦克风仍然用真实麦克风。

**Windows 不需要这一步**：直接使用默认输出设备的系统声音。如果会议软件把声音输出到别的设备，
请把那个设备设为系统默认输出或调整会议软件输出，这样 loopback 才能采集到对方声音。

使用：

- `Ctrl+Shift+Space`（macOS 为 `Cmd+Shift+Space`）开始或停止监听。
- macOS 第一次开始监听会请求麦克风权限：这里使用的是 BlackHole 虚拟输入设备，不会打开内置麦克风。
- Windows 开始监听时由 Electron 的 display-media handler 直接返回主屏 + `audio: 'loopback'`，不会弹出屏幕选择框。
- 说话过程中输入块实时显示 Qwen 的转写文本。Qwen 可能在句中停顿处提前断句，所以程序会暂存并合并相邻的 final；
  默认在最后一段 final 后约 1.5 秒没有新语音，才把完整问题一次性发给 DeepSeek。
- 如果对方又开始说话，会继续合并，不会在问题没问完时提前提交。
- 回答生成期间仍继续监听，新问题会排队，当前回答结束后再处理。
- Qwen 识别使用阿里云百炼账号，音频会上传到阿里云；只有最终文本会发给 DeepSeek。
- BlackHole 会收到多输出设备上的所有声音，不只是会议声音；开始监听前建议关闭提示音、音乐等其他声音。
- Windows loopback 采集的是当前默认输出设备的系统声音，同样包括其他应用的声音。

可选配置（写在 `.env`）：

```bash
QWEN_ASR_MODEL=qwen3-asr-flash-realtime
QWEN_ASR_URL=wss://dashscope.aliyuncs.com/api-ws/v1/realtime
ASR_LANGUAGE=zh
ASR_SILENCE_MS=400
VOICE_MERGE_MS=1500      # 最后一段 final 后，再等多久没有新语音才提交；太大变慢，太小仍可能拆题
AUDIO_INPUT_MATCH=blackhole   # 仅 macOS 使用；Windows 固定用 loopback
# 也可以为语音提问单独设置提示词
VOICE_PROMPT=以下是面试官语音识别得到的文字，请直接回答其中的问题。
```

### 手动分步启动（调试用）

如果只想单独启动某一部分：

```bash
# 终端 1：启动本机 DeepSeek 代理
python3 deepseek_server.py
# 可选环境变量：
#   DEEPSEEK_MODEL=deepseek-flash   模型，默认 deepseek-flash（支持图片输入）
#   DEEPSEEK_THINKING=disabled      默认直接回答；enabled 开启思考模式；keep 沿用请求设置
#   DEEPSEEK_BASE_URL=...           默认 https://api.deepseek.com

# 终端 2：样本
cd sample
npm install
npm start
```

想先不启动样本、只验证 key 和代理是否通，可以另开终端执行：

```bash
curl http://127.0.0.1:8765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","stream":false,"messages":[{"role":"user","content":"用一句话介绍你自己"}]}'
```

代理默认监听 `127.0.0.1:8765`，端点为 `/v1/chat/completions`，样本仍只允许连接本机地址。
模型默认使用 `deepseek-flash`，它支持 OpenAI 兼容的图片输入（base64 data URL），
因此整屏截图可以直接被模型读取。详见 DeepSeek 的
[Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) 和
[Vision 指南](https://api-docs.deepseek.com/guides/vision/)。

可用 `PROMPT='...' npm start` 自定义截图后的提问；设置 `API_URL=...` 指向其它本机代理时，
一键启动器会跳过自带的代理启动步骤，直接使用该地址。
代理日志只记录请求大小、模型、状态码、TTFB、分片数等元数据，不记录 key 或截图内容。

macOS 首次截屏需要在 系统设置 → 隐私与安全性 → 录屏 中授权终端或 Electron。
macOS 首次使用实时语音时，需要在 系统设置 → 隐私与安全性 → 麦克风 中允许 Electron
（BlackHole 作为虚拟输入设备也需要麦克风权限）；Windows 使用 loopback，不需要这个权限。

快捷键（macOS 用 Cmd）：

- `Ctrl+Shift+S` 截屏 -> 本机代理 -> DeepSeek，悬浮窗流式显示真实回答
- `Ctrl+Shift+Space` 开始/停止实时语音监听：系统音频 → Qwen Realtime ASR -> DeepSeek
- `Ctrl+Shift+D` 开关项目深挖模式，开启后语音问题会结合简历事实和主流游戏实现展开回答
- `Ctrl+Shift+R` 聚焦简历教练输入框
- `Ctrl+Shift+P` 切换防录屏开关（用于 A/B 对比）
- `Ctrl+Shift+T` 切换鼠标穿透：默认关闭穿透，可直接用滚轮滑动回答、选中复制、按住顶部标签栏拖动窗口；再按一次恢复穿透（用于检测实验的 A/B 对比）
- `Ctrl+Shift+H` 显示/隐藏
- `Ctrl+Shift+Q` 退出

悬浮窗高度会随回答内容自动调整（最多到当前屏幕可用高度）；内容超过屏幕高度时会自动滚到最新内容，
用滚轮可以查看前面的内容。窗口可按住顶部“⠿ 按住拖动”区域移动。

回答会按 Markdown 渲染，代码块带语法高亮，右上角有“复制”按钮；回答里的链接会用系统浏览器打开。
渲染依赖已放在 `sample/vendor/`（markdown-it 14.1.0、highlight.js 11.11.1），无需联网即可使用。

## 简历知识库与项目深挖

项目根目录现在包含本地简历知识库。导入过程使用 TF-IDF 稀疏向量和余弦相似度，原始 PDF 不会被修改，索引保存在 `data/resume-kb.json`。手机号和邮箱会在建立索引前隐藏。

首次导入或更换简历时，在项目根目录执行：

```bash
npm run resume:import -- "C:\Users\你的用户名\Documents\resume.pdf"
npm run resume:stats
npm run resume:query -- "角色移动怎么实现"
```

支持 PDF、TXT、Markdown、JSON 和 HTML。PDF 解析需要 Python，并安装 `pdfplumber` 或 `pypdf`：

```bash
python -m pip install pdfplumber pypdf
```

悬浮窗中新增了简历教练面板，可以手动选择“基于简历回答”“项目深挖”或“包装表达”。项目深挖会把简历事实、行业常见技术方案和需要确认的信息分开，适合练习回答角色移动、攻击判定、动画状态机、敌人 AI、相机和音频等问题。

语音链路沿用当前项目的系统音频方案。Windows 使用 Electron loopback，macOS 使用 BlackHole。语音识别完成后会自动提交给 DeepSeek。默认按简历事实生成回答，按 `Ctrl+Shift+D`，macOS 使用 `Cmd+Shift+D`，可以开关项目深挖模式。开启后，下一条语音问题会自动检索简历内容，并补充带有事实边界说明的主流实现参考。

```text
系统音频 → Qwen Realtime ASR → 本地简历检索 → DeepSeek → 悬浮窗回答
```

## 检测

```bash
# Windows
python detector\detect_windows.py          # 只列采集排除的窗口
python detector\detect_windows.py --all    # 列所有可见窗口，看误报基线
python detector\detect_windows.py --json

# macOS
pip install pyobjc-framework-Quartz
python3 detector/detect_macos.py
```

## 建议的实验

1. **主信号验证**：开着样本，打开腾讯会议/Zoom/飞书共享屏幕，确认对方看不到悬浮窗，同时检测器能抓到它。按 `Ctrl+Shift+P` 关闭保护再跑一次，对比结果。
2. **误报基线**：不开样本，在日常办公机上跑 `--all`，记录哪些正常软件也用采集排除（密码管理器、DRM 播放器、部分安全软件、输入法候选窗等），据此建白名单。
3. **流量特征**：样本截屏时会先产生一个几 MB 的 `application/json` POST 到本机代理（内含 base64 图片），代理随后向 `api.deepseek.com` 发起 TLS 请求并流式返回 SSE。样本日志里的 `ttfb_ms` / `ms` / `chunks` 可用来对照时序；真实工具通常由客户端进程直接访问大模型 API 域名，可以抓 DNS/SNI 做关联。
4. **对抗变体**：自己修改样本，尝试绕过检测器（如去掉 `skipTaskbar`、改进程名、把窗口做成原生 Win32/Swift 而不是 Electron），观察哪些信号仍然稳定。实践中通常只有采集排除这一项绕不开，因为工具不设它就会被录屏看到。
5. **截屏行为检测**：检测器目前只看窗口。进一步可以监控进程对屏幕采集 API 的调用（Windows 上用 ETW 或 API hook，macOS 上看录屏权限 TCC 记录和屏幕录制状态指示器）。

## 已知局限

- 检测需要在候选人机器上运行，纯网页面试拿不到这些信息。
- 第二台设备（手机拍屏）无法被本机检测发现。
- 实时语音支持 macOS（BlackHole）和 Windows（Electron loopback）的系统音频，不支持麦克风输入；Linux 暂未适配。
- Windows 的 loopback 采集本身没有在本仓库的开发机上实测，需要 Windows 10 2004+ 并实际验证。
- 内核级或驱动级的隐藏手段不在本样本范围内。
