// Input only. Leave the output silent to avoid acoustic feedback.
class Measurement extends AudioWorkletProcessor {
  process(inputs) {
    const mono = inputs[0]?.[0];
    if (mono) this.port.postMessage(mono);
    return true;
  }
}
registerProcessor('measurement', Measurement);
