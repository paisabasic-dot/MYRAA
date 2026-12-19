// AudioWorklet runs independently of the character renderer. Output stays
// silent, so connecting this node to the destination never monitors the mic.
class MyraaMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(256);
    this.used = 0;
  }

  process(inputs) {
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (let offset = 0; offset < samples.length;) {
      const count = Math.min(samples.length - offset, this.frame.length - this.used);
      this.frame.set(samples.subarray(offset, offset + count), this.used);
      offset += count;
      this.used += count;
      if (this.used === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(256);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("myraa-mic", MyraaMic);
