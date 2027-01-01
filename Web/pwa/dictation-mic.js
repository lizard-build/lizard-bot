"use strict";
// The microphone of dictation (dictation.inc.js), in the browser's audio thread: what it hears at the
// device's own rate goes out as 16 kHz mono in pieces of 40 ms, each with how loud it was. Asking the
// browser for 16 kHz itself gives silence on some devices.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.at = 0; // of the next sample to take, from the start of this block
    this.last = 0;
    this.before = 0;
    this.out = new Float32Array(640);
    this.n = 0;
    this.port.onmessage = () => { this.over = true; };
  }

  process(inputs) {
    if (this.ended) return false; // the browser may still ask
    if (this.over) {
      this.ended = true;
      this.send();
      this.port.postMessage(null);
      return false;
    }
    const x = inputs[0]?.[0];
    if (!x) return true;
    // Three samples to one before the rate comes down, so that what is above 8 kHz does not fold back.
    const smooth = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      const a = i ? x[i - 1] : this.last, c = i + 1 < x.length ? x[i + 1] : x[i];
      smooth[i] = this.step >= 2 ? (a + x[i] + c) / 3 : x[i];
    }
    for (; this.at < x.length; this.at += this.step) {
      const i = Math.floor(this.at), part = this.at - i;
      const a = i ? smooth[i - 1] : this.before;
      this.out[this.n++] = a + (smooth[i] - a) * part;
      if (this.n === this.out.length) this.send();
    }
    this.at -= x.length;
    this.last = x[x.length - 1];
    this.before = smooth[smooth.length - 1];
    return true;
  }

  send() {
    if (!this.n) return;
    const x = this.out.slice(0, this.n);
    let sum = 0;
    for (const v of x) sum += v * v;
    this.port.postMessage({ x, loud: Math.sqrt(sum / x.length) }, [x.buffer]);
    this.n = 0;
  }
}
registerProcessor("bot-mic", Mic);
