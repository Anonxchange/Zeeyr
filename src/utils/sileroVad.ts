// Single-thread WebAssembly Silero v5 neural Voice Activity Detector (VAD)
// Runs on 512-sample (32ms @ 16kHz) frames from our existing single microphone pipeline
// without spawning WebWorkers / requiring SharedArrayBuffer (COOP/COEP safe in iframes).

export interface SileroVadInstance {
  processPcm16Bytes: (pcm16Bytes: Uint8Array) => Promise<number>;
  reset: () => void;
  dispose: () => Promise<void>;
}

type OrtTensor = {
  data: Float32Array | BigInt64Array | Int32Array | number[];
  dispose?: () => void;
};

type OrtModule = {
  env: {
    logLevel?: string;
    wasm: {
      wasmPaths?: string | Record<string, string>;
      numThreads?: number;
      proxy?: boolean;
      simd?: boolean;
    };
  };
  Tensor: new (type: string, data: Float32Array | BigInt64Array | number[], dims?: number[]) => OrtTensor;
  InferenceSession: {
    create: (
      model: ArrayBuffer | Uint8Array,
      options?: { executionProviders?: string[]; graphOptimizationLevel?: string },
    ) => Promise<{
      run: (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>;
      release: () => Promise<void>;
    }>;
  };
};

const SILERO_FRAME_SAMPLES = 512;
const SILERO_CONTEXT_SAMPLES = 64;

let cachedOrtPromise: Promise<OrtModule> | null = null;
let cachedModelBytesPromise: Promise<Uint8Array> | null = null;

async function loadOrtWasm(): Promise<OrtModule> {
  if (!cachedOrtPromise) {
    cachedOrtPromise = (async () => {
      const mod = (await import('onnxruntime-web/wasm')) as unknown as OrtModule & {
        default?: OrtModule;
      };
      const ort = (mod.InferenceSession ? mod : mod.default) as OrtModule;
      if (!ort || !ort.InferenceSession || !ort.Tensor) {
        throw new Error('ONNX Runtime WebAssembly module unavailable');
      }
      const vadBase = `${window.location.origin}/vad/`;
      ort.env.logLevel = 'error';
      if (ort.env.wasm) {
        ort.env.wasm.wasmPaths = vadBase;
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
      }
      return ort;
    })().catch((err) => {
      cachedOrtPromise = null;
      throw err;
    });
  }
  return cachedOrtPromise;
}

async function loadSileroModelBytes(): Promise<Uint8Array> {
  if (!cachedModelBytesPromise) {
    cachedModelBytesPromise = (async () => {
      const modelUrl = `${window.location.origin}/vad/silero_vad_v5.onnx`;
      const resp = await fetch(modelUrl, { cache: 'force-cache' });
      if (!resp.ok) {
        throw new Error(`Failed to load Silero VAD model (${resp.status})`);
      }
      const buf = await resp.arrayBuffer();
      return new Uint8Array(buf);
    })().catch((err) => {
      cachedModelBytesPromise = null;
      throw err;
    });
  }
  return cachedModelBytesPromise;
}

function createZeroStateTensor(ort: OrtModule): OrtTensor {
  return new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
}

export async function createSileroVadDetector(): Promise<SileroVadInstance> {
  const [ort, modelBytes] = await Promise.all([loadOrtWasm(), loadSileroModelBytes()]);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });

  const srTensor = new ort.Tensor('int64', BigInt64Array.from([16000n]), [1]);
  let stateTensor = createZeroStateTensor(ort);
  let context = new Float32Array(SILERO_CONTEXT_SAMPLES);
  let disposed = false;
  let lastProb = 0;

  // Serialize ONNX session runs because LSTM state must be updated sequentially
  let chain: Promise<number> = Promise.resolve(0);
  let pendingRuns = 0;

  const runChunk = async (frameFloat: Float32Array): Promise<number> => {
    if (disposed) return lastProb;
    const withContext = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES);
    withContext.set(context, 0);
    withContext.set(frameFloat, SILERO_CONTEXT_SAMPLES);
    context = frameFloat.slice(-SILERO_CONTEXT_SAMPLES);

    const inputTensor = new ort.Tensor('float32', withContext, [1, withContext.length]);
    const prevState = stateTensor;
    const out = await session.run({
      input: inputTensor,
      state: prevState,
      sr: srTensor,
    });
    if (typeof inputTensor.dispose === 'function') {
      inputTensor.dispose();
    }
    if (out.stateN) {
      if (typeof prevState.dispose === 'function' && prevState !== out.stateN) {
        prevState.dispose();
      }
      stateTensor = out.stateN;
    }
    const prob = Number(out.output?.data?.[0] ?? 0);
    if (out.output && typeof out.output.dispose === 'function') {
      out.output.dispose();
    }
    lastProb = Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : lastProb;
    return lastProb;
  };

  return {
    processPcm16Bytes: (pcm16Bytes: Uint8Array): Promise<number> => {
      if (disposed) return Promise.resolve(0);
      // Avoid queuing runaway backlog on extremely slow CPUs
      if (pendingRuns >= 3) {
        return Promise.resolve(lastProb);
      }
      const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
      const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, sampleCount * 2);
      const frame = new Float32Array(SILERO_FRAME_SAMPLES);
      const copyCount = Math.min(SILERO_FRAME_SAMPLES, sampleCount);
      for (let i = 0; i < copyCount; i++) {
        frame[i] = view.getInt16(i * 2, true) / 32768;
      }

      pendingRuns += 1;
      const next = chain.then(
        () => runChunk(frame),
        () => runChunk(frame),
      ).finally(() => {
        pendingRuns = Math.max(0, pendingRuns - 1);
      });
      chain = next;
      return next;
    },
    reset: () => {
      context.fill(0);
      lastProb = 0;
      if (typeof stateTensor.dispose === 'function') {
        stateTensor.dispose();
      }
      stateTensor = createZeroStateTensor(ort);
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      try {
        await chain.catch(() => {});
        await session.release();
        if (typeof stateTensor.dispose === 'function') stateTensor.dispose();
        if (typeof srTensor.dispose === 'function') srTensor.dispose();
      } catch {
        // ignore disposal errors
      }
    },
  };
}
