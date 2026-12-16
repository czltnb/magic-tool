'use strict';

// Qwen Realtime ASR client (DashScope, WebSocket).
// Protocol reference: FUCKINTERVIEW's app/services/qwen_realtime_stt.py.
// Audio: 16kHz mono PCM16 little-endian, uploaded as base64 JSON frames.

const EventEmitter = require('events');
const WebSocket = require('ws');

const SAMPLE_RATE = 16000;
const CHUNK_BYTES = SAMPLE_RATE * 2 / 10;          // 100 ms
const MAX_BUFFER_BYTES = SAMPLE_RATE * 2 * 10;     // keep at most 10 s while connecting

class QwenRealtimeASR extends EventEmitter {
  constructor({ apiKey, url, language = 'zh', silenceMs = 400 }) {
    super();
    this.apiKey = String(apiKey || '').trim();
    this.url = url;
    this.language = language || 'zh';
    this.silenceMs = Number(silenceMs) > 0 ? Number(silenceMs) : 400;
    this.ws = null;
    this.ready = false;
    this.connecting = null;
    this.audioQueue = [];
    this.audioQueueBytes = 0;
    this.heartbeatTimer = null;
  }

  connect() {
    if (this.ready && this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.connecting) return this.connecting;
    if (!this.apiKey) {
      return Promise.reject(new Error('DASHSCOPE_API_KEY is not configured'));
    }

    const ws = new WebSocket(this.url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      handshakeTimeout: 15000,
      perMessageDeflate: false,
    });
    this.ws = ws;

    const readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const rejectOnce = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const resolveOnce = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      ws.once('open', () => {
        if (this.ws !== ws) return;
        try {
          this._sendSessionUpdate();
        } catch (error) {
          this.emit('error', error);
          rejectOnce(error);
          try { ws.close(); } catch {}
          return;
        }
        this.ready = true;
        resolveOnce();
        this._startHeartbeat();
        this._flushAudio();
        this.emit('ready');
      });

      ws.on('message', (data) => {
        if (this.ws !== ws) return;
        this._handleMessage(data);
      });

      ws.once('error', (error) => {
        if (this.ws !== ws) return;
        this.emit('error', error);
        rejectOnce(error);
      });

      ws.once('close', (code, reasonBuffer) => {
        this._stopHeartbeat();
        const wasCurrent = this.ws === ws;
        if (wasCurrent) {
          this.ws = null;
          this.ready = false;
        }
        const reason = reasonBuffer ? reasonBuffer.toString() : '';
        if (!settled) {
          rejectOnce(new Error(`Qwen WebSocket closed before ready (${code}${reason ? `: ${reason}` : ''})`));
        }
        if (wasCurrent) this.emit('close', { code, reason });
      });
    });

    this.connecting = readyPromise.finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  _sendSessionUpdate() {
    this._send({
      type: 'session.update',
      session: {
        modalities: ['text'],
        input_audio_format: 'pcm',
        sample_rate: SAMPLE_RATE,
        input_audio_transcription: { language: this.language },
        turn_detection: {
          type: 'server_vad',
          threshold: 0.2,
          silence_duration_ms: this.silenceMs,
        },
      },
    });
  }

  _send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Qwen WebSocket is not open');
    }
    this.ws.send(JSON.stringify(payload));
  }

  _handleMessage(data) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      this.emit('error', new Error('Qwen returned invalid JSON'));
      return;
    }

    switch (message.type) {
      case 'conversation.item.input_audio_transcription.text': {
        const text = `${message.text || ''}${message.stash || ''}`.trim();
        if (text) this.emit('partial', text);
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const transcript = String(message.transcript || '').trim();
        if (transcript) this.emit('final', transcript);
        break;
      }
      case 'session.finished':
        this.emit('finished');
        break;
      case 'input_audio_buffer.speech_started':
        this.emit('speech-start', message);
        break;
      case 'input_audio_buffer.speech_stopped':
        this.emit('speech-stop', message);
        break;
      case 'session.created':
      case 'session.updated':
        this.emit('session', message);
        break;
      case 'error': {
        const error = message.error || message;
        const errorMessage = typeof error === 'string'
          ? error
          : (error.message || error.code || JSON.stringify(error));
        this.emit('error', new Error(`Qwen ASR error: ${errorMessage}`));
        break;
      }
      default:
        this.emit('event', message);
        break;
    }
  }

  appendPcm(data) {
    if (!data || !data.length) return;
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    this.audioQueue.push(chunk);
    this.audioQueueBytes += chunk.length;
    while (this.audioQueueBytes > MAX_BUFFER_BYTES && this.audioQueue.length > 0) {
      const dropped = this.audioQueue.shift();
      this.audioQueueBytes -= dropped.length;
    }
    if (this.ready) this._flushAudio();
  }

  clearAudio() {
    this.audioQueue = [];
    this.audioQueueBytes = 0;
  }

  _flushAudio() {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.audioQueueBytes < CHUNK_BYTES) return;

    const joined = Buffer.concat(this.audioQueue, this.audioQueueBytes);
    this.audioQueue = [];
    this.audioQueueBytes = 0;
    let offset = 0;
    while (joined.length - offset >= CHUNK_BYTES) {
      const chunk = joined.subarray(offset, offset + CHUNK_BYTES);
      try {
        this._send({
          type: 'input_audio_buffer.append',
          audio: chunk.toString('base64'),
        });
      } catch (error) {
        const rest = Buffer.from(joined.subarray(offset));
        this.audioQueue = [rest];
        this.audioQueueBytes = rest.length;
        this.emit('error', error);
        return;
      }
      offset += CHUNK_BYTES;
    }
    if (offset < joined.length) {
      const rest = Buffer.from(joined.subarray(offset));
      this.audioQueue = [rest];
      this.audioQueueBytes = rest.length;
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch {}
      }
    }, 20000);
    this.heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  finish(timeoutMs = 2000) {
    if (!this.ready || !this.ws) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.removeListener('finished', end);
        this.removeListener('close', end);
        resolve();
      };
      const timer = setTimeout(end, timeoutMs);
      this.once('finished', end);
      this.once('close', end);
      try {
        this._send({ type: 'session.finish' });
      } catch {
        end();
      }
    });
  }

  close() {
    this._stopHeartbeat();
    this.ready = false;
    this.clearAudio();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(); } catch {}
    }
  }
}

module.exports = QwenRealtimeASR;
