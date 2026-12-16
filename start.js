#!/usr/bin/env node
'use strict';

// 一键启动器：自动启动 DeepSeek 代理并拉起 Electron 悬浮窗，退出时清理代理。
// 用法：在项目根目录执行 `npm start`，或双击 start.command（macOS）。
// 需要 Node.js 18+ 和 Python 3.9+。

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = __dirname;
const SAMPLE_DIR = path.join(ROOT, 'sample');
const PROXY_SCRIPT = path.join(ROOT, 'deepseek_server.py');

let proxyChild = null;
let electronChild = null;
let shuttingDown = false;

function log(message) {
  console.log(`[launcher] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestJson(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 100000) body += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

async function isOurProxy(port) {
  const data = await requestJson(`http://127.0.0.1:${port}/healthz`, 800);
  return Boolean(data && data.ok === true && typeof data.upstream === 'string');
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ port: 0, host: '127.0.0.1' }, () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

function hasApiKey() {
  if (String(process.env.DEEPSEEK_API_KEY || '').trim()) return true;
  let content;
  try {
    content = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  } catch {
    return false;
  }
  for (let line of content.split(/\r?\n/)) {
    line = line.trim();
    if (line.startsWith('export ')) line = line.slice(7).trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1 || line.slice(0, eq).trim() !== 'DEEPSEEK_API_KEY') continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) return true;
  }
  return false;
}

function findPython() {
  const candidates = [];
  if (process.env.PYTHON) candidates.push(process.env.PYTHON);
  if (process.platform === 'win32') candidates.push('python', 'py', 'python3');
  else candidates.push('python3', 'python');
  for (const cmd of candidates) {
    const result = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
    if (!result.error && result.status === 0) return cmd;
  }
  return null;
}

function ensureSampleDependencies() {
  const required = ['electron', 'ws'];
  if (required.every((name) => fs.existsSync(path.join(SAMPLE_DIR, 'node_modules', name)))) {
    return;
  }
  log('sample 依赖未安装，正在执行 npm install ...');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['install'], {
    cwd: SAMPLE_DIR,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error || result.status !== 0) {
    throw new Error('sample 依赖安装失败，请到 sample 目录手动执行 npm install');
  }
}

async function waitForProxy(port, child, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`DeepSeek 代理启动失败（退出码 ${child.exitCode}）`);
    }
    if (await isOurProxy(port)) return;
    await sleep(150);
  }
  throw new Error('等待 DeepSeek 代理启动超时');
}

async function prepareApiUrl() {
  // 用户显式指定 API_URL 时，直接使用，不由启动器管理代理
  if (process.env.API_URL) {
    log(`使用已有的 API_URL: ${process.env.API_URL}`);
    return process.env.API_URL;
  }

  const preferredPort = Number(process.env.PROXY_PORT) || 8765;
  if (await isOurProxy(preferredPort)) {
    log(`检测到已有 DeepSeek 代理（127.0.0.1:${preferredPort}），直接复用，退出时不会关闭它`);
    return `http://127.0.0.1:${preferredPort}/v1/chat/completions`;
  }

  let port = preferredPort;
  if (!(await isPortFree(port))) {
    port = await getFreePort();
    log(`端口 ${preferredPort} 已被占用，改用 ${port}`);
  }
  if (!hasApiKey()) {
    throw new Error('未检测到 DEEPSEEK_API_KEY：请把 key 填到项目根目录的 .env（DEEPSEEK_API_KEY=sk-...）后再启动');
  }
  if (!fs.existsSync(PROXY_SCRIPT)) {
    throw new Error(`找不到代理脚本：${PROXY_SCRIPT}`);
  }
  const python = findPython();
  if (!python) {
    throw new Error('找不到 Python 3：请先安装 Python 3.9+');
  }

  log(`启动 DeepSeek 代理：${python} deepseek_server.py ${port}`);
  proxyChild = spawn(python, [PROXY_SCRIPT, String(port)], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  proxyChild.on('exit', (code, signal) => {
    if (!shuttingDown) {
      log(`DeepSeek 代理已退出 (code=${code}, signal=${signal})`);
      if (electronChild) electronChild.kill('SIGTERM');
    }
  });
  await waitForProxy(port, proxyChild);
  log('DeepSeek 代理已就绪');
  return `http://127.0.0.1:${port}/v1/chat/completions`;
}

function launchElectron(apiUrl) {
  let electronPath;
  try {
    electronPath = require(path.join(SAMPLE_DIR, 'node_modules', 'electron'));
  } catch (error) {
    throw new Error(`无法加载 Electron：${error.message}`);
  }
  if (typeof electronPath !== 'string') {
    throw new Error('sample/node_modules/electron 未正确安装');
  }

  const env = { ...process.env, API_URL: apiUrl };
  // 某些终端/测试环境会把 Electron 当普通 Node 运行，强制去掉
  delete env.ELECTRON_RUN_AS_NODE;

  log('启动 Electron 悬浮窗...');
  electronChild = spawn(electronPath, ['.'], {
    cwd: SAMPLE_DIR,
    env,
    stdio: 'inherit',
  });
  return new Promise((resolve, reject) => {
    electronChild.once('error', reject);
    electronChild.once('exit', (code, signal) => {
      electronChild = null;
      resolve({ code, signal });
    });
  });
}

function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // 忽略已退出进程
  }
}

function stopChildren() {
  stopChild(electronChild);
  stopChild(proxyChild);
}

function cleanup(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopChildren();
  setTimeout(() => process.exit(code), 200).unref();
}

async function main() {
  log('正在准备启动...');
  const apiUrl = await prepareApiUrl();
  ensureSampleDependencies();
  const result = await launchElectron(apiUrl);
  log(`Electron 已退出 (code=${result.code}, signal=${result.signal})`);
  cleanup(result.code || 0);
}

function installSignalHandlers() {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      log(`收到 ${signal}，正在关闭...`);
      cleanup(0);
    });
  }
}

if (require.main === module) {
  installSignalHandlers();
  process.on('exit', stopChildren);
  main().catch((error) => {
    console.error(`[launcher] 启动失败：${error.message}`);
    cleanup(1);
  });
}

module.exports = {
  hasApiKey,
  findPython,
  isOurProxy,
  isPortFree,
  getFreePort,
  prepareApiUrl,
  launchElectron,
  stopChildren,
  cleanup,
};
