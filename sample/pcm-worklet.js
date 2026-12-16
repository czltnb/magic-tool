// 16 kHz mono PCM capture worklet.
// Accumulates 1600-sample (100 ms) frames and posts Int16 ArrayBuffers to the page.
class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(1600);
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    let index = 0;
    while (index < channel.length) {
      const take = Math.min(channel.length - index, this.samples.length - this.offset);
      this.samples.set(channel.subarray(index, index + take), this.offset);
      this.offset += take;
      index += take;

      if (this.offset === this.samples.length) {
        const pcm = new Int16Array(this.samples.length);
        for (let i = 0; i < this.samples.length; i += 1) {
          const sample = Math.max(-1, Math.min(1, this.samples[i]));
          pcm[i] = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
        }
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-worklet', PcmWorklet);
