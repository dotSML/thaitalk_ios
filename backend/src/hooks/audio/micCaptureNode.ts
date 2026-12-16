const WORKLET_PROCESSOR_NAME = 'khuu-pcm-capture-processor';

// Runs on the browser's dedicated audio rendering thread so live subtitle UI renders
// never cause microphone frame dropouts, posting clean untouched 20 ms Float32 chunks
// scaled to the native AudioWorklet sampleRate (960 @ 48 kHz, 882 @ 44.1 kHz, 320 @ 16 kHz, 160 @ 8 kHz).
const WORKLET_SOURCE = `
class KhuuPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr =
      typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0
        ? sampleRate
        : 48000;
    this._chunkSize = Math.max(160, Math.round(sr * 0.02));
    this._buffer = new Float32Array(this._chunkSize);
    this._offset = 0;
    this._stopped = false;
    this.port.onmessage = (ev) => {
      if (ev.data === 'stop') {
        this._stopped = true;
      }
    };
  }

  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    let i = 0;
    while (i < channel.length) {
      const remaining = this._chunkSize - this._offset;
      const toCopy = Math.min(remaining, channel.length - i);
      this._buffer.set(channel.subarray(i, i + toCopy), this._offset);
      this._offset += toCopy;
      i += toCopy;
      if (this._offset >= this._chunkSize) {
        const out = this._buffer;
        this.port.postMessage(out, [out.buffer]);
        this._buffer = new Float32Array(this._chunkSize);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_PROCESSOR_NAME}', KhuuPcmCaptureProcessor);
`;

const loadedContextPromises = new WeakMap<AudioContext, Promise<void>>();
const activeCaptureNodes = new Set<AudioNode>();

export interface MicCaptureHandle {
  mode: 'worklet' | 'script-processor';
  disconnect: () => void;
}

/**
 * Attaches a background-thread AudioWorklet microphone capture node to `inputNode`,
 * falling back seamlessly to ScriptProcessorNode on browsers without AudioWorklet support.
 */
export async function attachMicCaptureNode(
  ctx: AudioContext,
  inputNode: AudioNode,
  onFrame: (samples: Float32Array) => void,
  options?: { forceScriptProcessor?: boolean; preferWorklet?: boolean }
): Promise<MicCaptureHandle> {
  const zeroGain = ctx.createGain();
  zeroGain.gain.value = 0;

  const forceScriptProcessor =
    Boolean(options?.forceScriptProcessor) && !options?.preferWorklet;

  if (
    !forceScriptProcessor &&
    typeof AudioWorkletNode !== 'undefined' &&
    ctx.audioWorklet &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    try {
      let loadPromise = loadedContextPromises.get(ctx);
      if (!loadPromise) {
        const blob = new Blob([WORKLET_SOURCE], {
          type: 'application/javascript',
        });
        const blobUrl = URL.createObjectURL(blob);
        loadPromise = ctx.audioWorklet
          .addModule(blobUrl)
          .then(() => {
            URL.revokeObjectURL(blobUrl);
          })
          .catch((err) => {
            URL.revokeObjectURL(blobUrl);
            loadedContextPromises.delete(ctx);
            throw err;
          });
        loadedContextPromises.set(ctx, loadPromise);
      }
      await loadPromise;
      if (ctx.state === 'closed') {
        throw new Error('AudioContext closed before mic capture attached.');
      }

      const worklet = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data instanceof Float32Array && ev.data.length > 0) {
          onFrame(ev.data);
        }
      };
      try {
        inputNode.connect(worklet);
        worklet.connect(zeroGain);
        zeroGain.connect(ctx.destination);
      } catch (connectErr) {
        worklet.port.onmessage = null;
        try {
          worklet.port.close();
        } catch {
          // Ignore port close error
        }
        for (const node of [worklet, zeroGain]) {
          try {
            node.disconnect();
          } catch {
            // Ignore disconnect error
          }
        }
        throw connectErr;
      }
      activeCaptureNodes.add(worklet);

      return {
        mode: 'worklet',
        disconnect: () => {
          activeCaptureNodes.delete(worklet);
          worklet.port.onmessage = null;
          try {
            worklet.port.postMessage('stop');
          } catch {
            // Ignore postMessage errors on closed port
          }
          try {
            worklet.port.close();
          } catch {
            // Ignore port close errors
          }
          for (const node of [worklet, zeroGain]) {
            try {
              node.disconnect();
            } catch {
              // Ignore disconnect errors
            }
          }
        },
      };
    } catch (err) {
      if (ctx.state === 'closed') {
        throw err;
      }
      // Fall through cleanly to ScriptProcessorNode
    }
  }

  if (ctx.state === 'closed') {
    throw new Error('AudioContext closed before mic capture attached.');
  }

  const processor = ctx.createScriptProcessor(2048, 1, 1);
  processor.onaudioprocess = (ev) => {
    const rawSamples = ev.inputBuffer.getChannelData(0);
    if (rawSamples.length > 0) {
      onFrame(rawSamples);
    }
  };
  try {
    inputNode.connect(processor);
    processor.connect(zeroGain);
    zeroGain.connect(ctx.destination);
  } catch (connectErr) {
    processor.onaudioprocess = null;
    for (const node of [processor, zeroGain]) {
      try {
        node.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
    throw connectErr;
  }
  activeCaptureNodes.add(processor);

  return {
    mode: 'script-processor',
    disconnect: () => {
      activeCaptureNodes.delete(processor);
      processor.onaudioprocess = null;
      for (const node of [processor, zeroGain]) {
        try {
          node.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    },
  };
}
