// Both inputs belong to the same render quantum. The output stays silent.
class PairedAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.used = 0
    this.a = new Float32Array(4096)
    this.b = new Float32Array(4096)
  }

  process(inputs) {
    const a = inputs[0][0], b = inputs[1][0]
    if (!a || !b) {
      this.used = 0
      return true
    }
    let offset = 0
    while (offset < a.length) {
      const count = Math.min(a.length - offset, this.a.length - this.used)
      this.a.set(a.subarray(offset, offset + count), this.used)
      this.b.set(b.subarray(offset, offset + count), this.used)
      this.used += count
      offset += count
      if (this.used === this.a.length) {
        this.port.postMessage({ frame: currentFrame + offset - this.used, a: this.a, b: this.b }, [this.a.buffer, this.b.buffer])
        this.used = 0
        this.a = new Float32Array(4096)
        this.b = new Float32Array(4096)
      }
    }
    return true
  }
}
registerProcessor('paired-audio', PairedAudioProcessor)
