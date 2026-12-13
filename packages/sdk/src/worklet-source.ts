/**
 * Source of the capture AudioWorklet, as a string so the published ESM package has no extra file to
 * resolve. The engine loads it through a Blob URL. It runs in the AudioWorkletGlobalScope, so it
 * must not reference anything from this module.
 *
 * While `active`, each 128-frame render quantum of the first input channel is copied and posted to
 * the main thread, with the context's frame counter,, where it goes into a ring buffer. A message `{ active: boolean }` toggles it.
 */
export const CAPTURE_PROCESSOR_NAME = "beepbeep-capture";

export const CAPTURE_WORKLET_SOURCE = `
class BeepBeepCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.port.onmessage = (event) => { this.active = event.data.active === true; };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (this.active && channel) {
      const copy = new Float32Array(channel);
      this.port.postMessage({ frame: currentFrame, samples: copy }, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(CAPTURE_PROCESSOR_NAME)}, BeepBeepCapture);
`;
