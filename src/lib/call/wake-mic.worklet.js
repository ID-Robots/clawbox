// The microphone, 80 ms at a time, straight to whoever listens: a worker, so
// that a busy page neither loses sound nor is held up by it. Plain JavaScript,
// because a worklet is loaded as the file it is.
class WakeMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(1280);
    this.filled = 0;
    this.port.onmessage = (event) => { this.out = event.data; };
  }

  process([[input]]) {
    if (input && this.out) this.pass(input);
    return true;
  }

  pass(input) {
    for (let from = 0; from < input.length;) {
      const part = input.subarray(from, from + this.chunk.length - this.filled);
      this.chunk.set(part, this.filled);
      this.filled += part.length;
      from += part.length;
      if (this.filled === this.chunk.length) {
        this.out.postMessage(this.chunk, [this.chunk.buffer]);
        this.chunk = new Float32Array(1280);
        this.filled = 0;
      }
    }
  }
}

registerProcessor("clawbox-wake-mic", WakeMic);
