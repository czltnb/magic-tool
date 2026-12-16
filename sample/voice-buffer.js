'use strict';

// Qwen 的实时识别会按它自己的 VAD 断句，停顿稍长就可能把一道题拆成多个 final。
// 这里把连续的 final 暂存，只有在真正没有新语音后才一次性提交给 DeepSeek。

function normalizeTranscript(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

const FILLER_TRANSCRIPT = /^(?:嗯+|啊+|呃+|额+|哦+|噢+|好的|好|行|ok|okay)[\s。.,，!！?？]*$/i;

function isUsefulTranscript(text) {
  if (!text) return false;
  if (!/[A-Za-z0-9\u3400-\u9fff]/.test(text)) return false;
  if (FILLER_TRANSCRIPT.test(text)) return false;
  return true;
}

function appendTranscript(left, right) {
  const a = normalizeTranscript(left);
  const b = normalizeTranscript(right);
  if (!a) return b;
  if (!b) return a;
  const cjk = /[\u3400-\u9fff]/;
  if (cjk.test(a[a.length - 1]) || cjk.test(b[0])) return `${a}${b}`;
  return `${a} ${b}`;
}

class VoiceQuestionBuffer {
  constructor({ mergeMs = 1500, onDisplay = () => {}, onQuestion = () => {} } = {}) {
    const ms = Number(mergeMs);
    this.mergeMs = Number.isFinite(ms) && ms >= 0 ? ms : 1500;
    this.onDisplay = onDisplay;
    this.onQuestion = onQuestion;
    this.pending = '';
    this.timer = null;
    this.lastFinal = '';
    this.lastFinalAt = 0;
  }

  _clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  _scheduleFlush() {
    if (!this.pending) return;
    this._clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.mergeMs);
    this.timer.unref?.();
  }

  onPartial(text) {
    const partial = normalizeTranscript(text);
    if (!partial) return;
    // 出现新的 partial 说明还在继续说话，先不要提交已经暂存的 final。
    this._clearTimer();
    this.onDisplay(appendTranscript(this.pending, partial));
  }

  onSpeechStart() {
    // 新的一段语音开始，延长等待；真正收到 partial/final 后会继续更新。
    if (this.pending) this._scheduleFlush();
  }

  onFinal(rawText) {
    const text = normalizeTranscript(rawText);
    if (!isUsefulTranscript(text)) return false;
    const now = Date.now();
    if (text === this.lastFinal && now - this.lastFinalAt < 1500) return false;
    this.lastFinal = text;
    this.lastFinalAt = now;
    this.pending = appendTranscript(this.pending, text);
    this.onDisplay(this.pending);
    this._scheduleFlush();
    return true;
  }

  // 停止监听/收到静音收尾时，把暂存的内容也安排提交。
  schedule() {
    if (this.pending) this._scheduleFlush();
  }

  flush() {
    this._clearTimer();
    const text = normalizeTranscript(this.pending);
    this.pending = '';
    if (!isUsefulTranscript(text)) return null;
    this.onQuestion(text);
    return text;
  }

  reset() {
    this._clearTimer();
    this.pending = '';
    this.lastFinal = '';
    this.lastFinalAt = 0;
  }

  dispose() {
    this._clearTimer();
  }
}

module.exports = {
  VoiceQuestionBuffer,
  normalizeTranscript,
  isUsefulTranscript,
  appendTranscript,
};
