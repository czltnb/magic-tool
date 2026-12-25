'use strict';

// 本地简历知识库。
// 使用 TF-IDF 稀疏向量和余弦相似度，避免把简历上传到第三方嵌入服务。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = __dirname;
const DEFAULT_INDEX_PATH = path.join(ROOT, 'data', 'resume-kb.json');
const MAX_CHUNK_CHARS = 420;
const CHUNK_OVERLAP_CHARS = 120;
const PDF_EXTRACTOR = path.join(ROOT, 'extract_resume_pdf.py');

function getIndexPath(customPath) {
  return customPath || process.env.RESUME_KB_PATH || DEFAULT_INDEX_PATH;
}

function normalizeText(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stripHtml(value) {
  return normalizeText(String(value || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>'));
}

function flattenJson(value, output = []) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    output.push(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) flattenJson(item, output);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      output.push(key);
      flattenJson(item, output);
    }
  }
  return output;
}

function redactSensitiveText(value) {
  return String(value || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[邮箱已隐藏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]');
}

function extractPdfText(absolutePath) {
  const candidates = [];
  if (process.env.PYTHON) candidates.push({ command: process.env.PYTHON, args: [] });
  candidates.push({ command: 'python', args: [] }, { command: 'py', args: ['-3'] });
  let lastError = null;
  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, [...candidate.args, PDF_EXTRACTOR, absolutePath], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (!result.error && result.status === 0 && result.stdout) return normalizeText(result.stdout);
    lastError = result.error || new Error(String(result.stderr || `退出码 ${result.status}`));
  }
  throw new Error(`PDF 解析失败，请确认 Python 已安装 pdfplumber 或 pypdf。${lastError ? ` ${lastError.message}` : ''}`);
}

function readSourceFile(filePath) {
  const absolutePath = path.resolve(filePath);
  const extension = path.extname(absolutePath).toLowerCase();
  const raw = fs.readFileSync(absolutePath);

  if (extension === '.pdf') return redactSensitiveText(extractPdfText(absolutePath));
  if (extension === '.json') {
    try {
      return redactSensitiveText(normalizeText(flattenJson(JSON.parse(raw.toString('utf8'))).join('\n')));
    } catch (error) {
      throw new Error(`JSON 简历解析失败: ${error.message}`);
    }
  }
  if (extension === '.html' || extension === '.htm') return redactSensitiveText(stripHtml(raw.toString('utf8')));
  if (extension === '.doc' || extension === '.docx') {
    throw new Error('Word 文件暂未直接解析，请另存为 PDF、纯文本或 Markdown 后导入');
  }
  return redactSensitiveText(normalizeText(raw.toString('utf8')));
}

const QUERY_HINTS = [
  { pattern: /角色|人物|移动|走路|冲刺|闪避|跳跃/, hint: '角色移动 输入 Enhanced Input CharacterMovement 移动动画 状态机 相机控制' },
  { pattern: /攻击|战斗|伤害|连招|硬直|碰撞/, hint: '攻击 战斗动画 蒙太奇 状态机 碰撞检测 伤害结算 硬直 冷却' },
  { pattern: /锁定|目标|视角|镜头/, hint: '锁定 球形射线 距离 视角夹角 存活状态 Find Look at Rotation 相机' },
  { pattern: /寻敌|追击|怪物|敌人|AI/, hint: '敌人 AI 寻敌 追击 攻击 状态判定 寻路' },
  { pattern: /拾取|血瓶|交互/, hint: '拾取 血瓶 回复 范围检测 按键触发 Blueprint Interface 交互' },
  { pattern: /音频|声音|脚步|音效/, hint: '音频 音效 低频占比 步频 WAV PCM Python 工具链' },
  { pattern: /多少人|几个人|团队|成员|协作/, hint: '个人独立开发 个人全栈开发 实习 团队 协作 职责' },
  { pattern: /实习|完美世界|散夜|Roblox/, hint: '实习经历 完美世界 Unreal Engine Roblox Studio Lua Luau 玩法策划 开发 联调' },
  { pattern: /UE5|Unreal|蓝图|组件|Enhanced Input/, hint: 'Unreal Engine 5 Blueprint ActorComponent Enhanced Input Blueprint Interface' },
  { pattern: /Unity|动画|寻路/, hint: 'Unity 动作冒险 战斗逻辑 动画系统 主角 怪物 寻路 状态判定' },
  { pattern: /怎么实现|如何实现|具体细节|原理|流程/, hint: '实现流程 技术栈 逻辑架构 组件化 事件驱动 测试 联调 排错' },
];

function expandResumeQuery(query) {
  const base = String(query || '').trim();
  const hints = QUERY_HINTS.filter((item) => item.pattern.test(base)).map((item) => item.hint);
  return [base, ...hints].filter(Boolean).join(' ');
}

function tokenize(text) {
  const input = String(text || '').toLowerCase();
  const tokens = [];

  // 英文、数字、技术栈名称和常见版本号作为完整词保留。
  const latin = input.match(/[a-z0-9][a-z0-9+#._/-]*/g) || [];
  tokens.push(...latin);

  // 中文按单字和相邻双字切分，能覆盖“项目经验”“数据分析”等简历问法。
  const cjkRuns = input.match(/[\u3400-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    for (const char of run) tokens.push(char);
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.push(run.slice(i, i + 2));
    }
  }

  return tokens.filter((token) => token.length > 0);
}

function splitLongBlock(block) {
  const text = normalizeText(block);
  if (!text) return [];
  if (text.length <= MAX_CHUNK_CHARS) return [text];

  const sentences = text.split(/(?<=[。！？!?；;])\s*|\n+/).map(normalizeText).filter(Boolean);
  const result = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > MAX_CHUNK_CHARS) {
      if (current) {
        result.push(current);
        current = '';
      }
      for (let start = 0; start < sentence.length; start += MAX_CHUNK_CHARS - CHUNK_OVERLAP_CHARS) {
        result.push(sentence.slice(start, start + MAX_CHUNK_CHARS));
      }
      continue;
    }
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length <= MAX_CHUNK_CHARS) current = candidate;
    else {
      result.push(current);
      current = sentence;
    }
  }
  if (current) result.push(current);
  return result;
}

function splitIntoChunks(text) {
  const prepared = normalizeText(text)
    .replace(/\n(?=▪)/g, '\n\n')
    .replace(/\n(?=\d+\.\s)/g, '\n\n')
    .replace(/(?<!\n)\s+▪\s+/g, '\n\n▪ ');
  const blocks = prepared.split(/\n\s*\n/).map(normalizeText).filter(Boolean);
  const chunks = [];
  let current = '';
  for (const block of blocks) {
    const parts = splitLongBlock(block);
    for (const part of parts) {
      const candidate = current ? `${current}\n${part}` : part;
      if (candidate.length <= MAX_CHUNK_CHARS) current = candidate;
      else {
        if (current) chunks.push(current);
        current = part;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function countTokens(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
  return counts;
}

function buildVector(tokens, idf) {
  const counts = countTokens(tokens);
  const vector = {};
  let normSquared = 0;
  for (const [token, count] of counts) {
    const idfValue = idf[token];
    if (!idfValue) continue;
    const weight = (count / tokens.length) * idfValue;
    vector[token] = weight;
    normSquared += weight * weight;
  }
  return { vector, norm: Math.sqrt(normSquared) };
}

function buildIndexFromText(text, sourceName = 'resume') {
  const chunks = splitIntoChunks(text);
  if (!chunks.length) throw new Error('简历没有可建立索引的文本内容');

  const tokenized = chunks.map((chunk) => tokenize(chunk));
  const documentFrequency = new Map();
  for (const tokens of tokenized) {
    for (const token of new Set(tokens)) {
      documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
    }
  }

  const totalDocuments = chunks.length;
  const idf = {};
  for (const [token, frequency] of documentFrequency) {
    idf[token] = Math.log((totalDocuments + 1) / (frequency + 1)) + 1;
  }

  return {
    version: 1,
    type: 'local-tfidf-resume-index',
    createdAt: new Date().toISOString(),
    sourceName,
    chunkCount: chunks.length,
    idf,
    chunks: chunks.map((chunk, index) => {
      const built = buildVector(tokenized[index], idf);
      return {
        id: `resume-${index + 1}`,
        text: chunk,
        vector: built.vector,
        norm: built.norm,
      };
    }),
  };
}

function saveIndex(index, customPath) {
  const indexPath = getIndexPath(customPath);
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  return indexPath;
}

function loadIndex(customPath) {
  const indexPath = getIndexPath(customPath);
  if (!fs.existsSync(indexPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (error) {
    throw new Error(`简历知识库损坏，请重新导入: ${error.message}`);
  }
}

function cosineSimilarity(left, leftNorm, right, rightNorm) {
  if (!leftNorm || !rightNorm) return 0;
  let dot = 0;
  const smaller = Object.keys(left).length <= Object.keys(right).length ? left : right;
  const larger = smaller === left ? right : left;
  for (const token of Object.keys(smaller)) {
    if (larger[token]) dot += smaller[token] * larger[token];
  }
  return dot / (leftNorm * rightNorm);
}

function searchIndex(index, query, topK = 5) {
  if (!index || !Array.isArray(index.chunks) || !index.chunks.length) return [];
  const tokens = tokenize(expandResumeQuery(query));
  if (!tokens.length) return [];
  const built = buildVector(tokens, index.idf || {});
  return index.chunks
    .map((chunk) => ({
      id: chunk.id,
      text: chunk.text,
      score: cosineSimilarity(built.vector, built.norm, chunk.vector || {}, chunk.norm || 0),
      sourceName: index.sourceName,
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Number(topK) || 5));
}

function importResume(filePath, customIndexPath) {
  const absolutePath = path.resolve(filePath);
  if (!fs.existsSync(absolutePath)) throw new Error(`找不到简历文件: ${absolutePath}`);
  const text = readSourceFile(absolutePath);
  const index = buildIndexFromText(text, path.basename(absolutePath));
  const indexPath = saveIndex(index, customIndexPath);
  return { indexPath, chunkCount: index.chunkCount, sourceName: index.sourceName };
}

function hasResumeIndex(customPath) {
  return Boolean(loadIndex(customPath));
}

function searchResume(query, topK = 5, customPath) {
  return searchIndex(loadIndex(customPath), query, topK);
}

function printUsage() {
  console.log([
    '用法:',
    '  node resume-kb.js import <简历.pdf|.txt|.md|.json|.html>',
    '  node resume-kb.js query <问题>',
    '  node resume-kb.js stats',
    '',
    '默认索引文件: data/resume-kb.json',
    'PDF 解析依赖: Python + pdfplumber 或 pypdf',
  ].join('\n'));
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'import') {
      if (!args[0]) throw new Error('请提供简历文件路径');
      const result = importResume(args[0]);
      console.log(`已导入 ${result.sourceName}`);
      console.log(`分块数量: ${result.chunkCount}`);
      console.log(`索引文件: ${result.indexPath}`);
    } else if (command === 'query') {
      if (!args.length) throw new Error('请提供查询问题');
      const results = searchResume(args.join(' '), 5);
      if (!results.length) {
        console.log('没有检索到相关简历内容');
      } else {
        for (const item of results) {
          console.log(`\n[${item.score.toFixed(4)}] ${item.id}`);
          console.log(item.text);
        }
      }
    } else if (command === 'stats') {
      const index = loadIndex();
      if (!index) console.log('简历知识库尚未建立');
      else console.log(JSON.stringify({
        sourceName: index.sourceName,
        createdAt: index.createdAt,
        chunkCount: index.chunkCount,
        vocabularySize: Object.keys(index.idf || {}).length,
        indexPath: getIndexPath(),
      }, null, 2));
    } else {
      printUsage();
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`操作失败: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  buildIndexFromText,
  expandResumeQuery,
  getIndexPath,
  hasResumeIndex,
  importResume,
  loadIndex,
  readSourceFile,
  saveIndex,
  searchIndex,
  searchResume,
  splitIntoChunks,
  tokenize,
};


