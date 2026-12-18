// Blob-URL AudioWorkletProcessor with:
// 1. 85Hz DC-block high-pass filter (removes rumble, AC hum, handling thuds)
// 2. Cascaded 2nd-order Butterworth 7.2kHz anti-aliasing low-pass filter before 16kHz decimation
// 3. Soft-knee peak limiter + 300Hz-3400Hz speech-band voiceLikelihood estimation
// 4. Zero-churn 32ms (512-sample) 16kHz PCM16 frame emission off the UI thread (1:1 aligned with Silero v5 VAD).

export const MIC_WORKLET_PROCESSOR_NAME = 'relaytone-mic-processor';

const MIC_WORKLET_SOURCE = `
class RelayToneMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._inBuf = new Float32Array(8192);
    this._inLen = 0;
    this._readPos = 0;
    this._ratio = sampleRate / 16000;
    this._frameSamples = 512; // 32ms @ 16kHz (1:1 Silero v5 frame)
    this._outPcm = new Int16Array(this._frameSamples);
    this._outIdx = 0;
    this._sumSq = 0;
    this._sumSqSpeech = 0;
    this._zeroCrossings = 0;
    this._prevOutSample = 0;

    // 1st-order 85Hz DC-block / high-pass filter
    const rc = 1 / (2 * Math.PI * 85);
    const dt = 1 / Math.max(8000, sampleRate);
    this._hpAlpha = rc / (rc + dt);
    this._prevX = 0;
    this._prevY = 0;

    // 2nd-order Butterworth Low-Pass anti-aliasing filter (fc = 7200Hz) when downsampling
    this._useAaf = sampleRate > 16500;
    this._aafZ1 = 0;
    this._aafZ2 = 0;
    if (this._useAaf) {
      const fc = Math.min(7200, sampleRate * 0.43);
      const K = Math.tan((Math.PI * fc) / sampleRate);
      const Q = Math.SQRT1_2;
      const norm = 1 / (1 + K / Q + K * K);
      this._b0 = K * K * norm;
      this._b1 = 2 * this._b0;
      this._b2 = this._b0;
      this._a1 = 2 * (K * K - 1) * norm;
      this._a2 = (1 - K / Q + K * K) * norm;
    } else {
      this._b0 = 1; this._b1 = 0; this._b2 = 0; this._a1 = 0; this._a2 = 0;
    }

    // 16kHz speech-band estimator (300Hz HPF + 3400Hz LPF) for noise vs. voice discrimination
    const rcHp300 = 1 / (2 * Math.PI * 300);
    const dt16k = 1 / 16000;
    this._spHpAlpha = rcHp300 / (rcHp300 + dt16k);
    const rcLp3400 = 1 / (2 * Math.PI * 3400);
    this._spLpAlpha = dt16k / (rcLp3400 + dt16k);
    this._spPrevX = 0;
    this._spPrevHp = 0;
    this._spPrevLp = 0;
  }

  process(inputs) {
    const channel = inputs && inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;

    const needed = this._inLen + channel.length;
    if (needed > this._inBuf.length) {
      const next = new Float32Array(Math.max(needed * 2, 8192));
      next.set(this._inBuf.subarray(0, this._inLen));
      this._inBuf = next;
    }

    const alpha = this._hpAlpha;
    let prevX = this._prevX;
    let prevY = this._prevY;
    const useAaf = this._useAaf;
    const b0 = this._b0, b1 = this._b1, b2 = this._b2, a1 = this._a1, a2 = this._a2;
    let z1 = this._aafZ1;
    let z2 = this._aafZ2;
    let writePos = this._inLen;

    for (let i = 0; i < channel.length; i++) {
      const x = channel[i];
      const hp = alpha * (prevY + x - prevX);
      prevX = x;
      prevY = hp;

      let out = hp;
      if (useAaf) {
        out = b0 * hp + z1;
        z1 = b1 * hp - a1 * out + z2;
        z2 = b2 * hp - a2 * out;
      }
      this._inBuf[writePos++] = out;
    }
    this._prevX = prevX;
    this._prevY = prevY;
    this._aafZ1 = z1;
    this._aafZ2 = z2;
    this._inLen = writePos;

    const ratio = this._ratio;
    while (this._readPos + 1 < this._inLen) {
      const idx = Math.floor(this._readPos);
      const frac = this._readPos - idx;
      const s0 = this._inBuf[idx] || 0;
      const s1 = this._inBuf[idx + 1] !== undefined ? this._inBuf[idx + 1] : s0;
      const sample = s0 + (s1 - s0) * frac;

      // Soft-knee saturation above 0.92 prevents harsh int16 clipping on close-mic plosives
      let limited = sample;
      const absS = limited < 0 ? -limited : limited;
      if (absS > 0.92) {
        const excess = absS - 0.92;
        const compressed = 0.92 + excess / (1 + excess * 12);
        limited = limited < 0 ? -compressed : compressed;
      }
      const clamped = limited < -1 ? -1 : limited > 1 ? 1 : limited;

      // Speech-band (300Hz-3400Hz) energy & ZCR tracking @ 16kHz
      const spHp = this._spHpAlpha * (this._spPrevHp + clamped - this._spPrevX);
      this._spPrevX = clamped;
      this._spPrevHp = spHp;
      const spLp = this._spPrevLp + this._spLpAlpha * (spHp - this._spPrevLp);
      this._spPrevLp = spLp;

      this._sumSq += clamped * clamped;
      this._sumSqSpeech += spLp * spLp;
      if ((clamped >= 0) !== (this._prevOutSample >= 0)) {
        this._zeroCrossings += 1;
      }
      this._prevOutSample = clamped;

      this._outPcm[this._outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      this._readPos += ratio;

      if (this._outIdx === this._frameSamples) {
        const rms = Math.sqrt(this._sumSq / this._frameSamples);
        const speechRms = Math.sqrt(this._sumSqSpeech / this._frameSamples);
        const bandRatio = rms > 1e-6 ? Math.min(1.5, speechRms / rms) : 0;
        const zcr = this._zeroCrossings / this._frameSamples;
        const zcrPenalty = zcr > 0.45 ? 0.45 : 1.0;
        const voiceLikelihood = Math.max(0, Math.min(1, bandRatio * 1.15 * zcrPenalty));

        const transferBuf = this._outPcm.buffer;
        this.port.postMessage(
          { pcm16Buffer: transferBuf, rms, speechRms, voiceLikelihood, frameMs: 32 },
          [transferBuf],
        );
        this._outPcm = new Int16Array(this._frameSamples);
        this._outIdx = 0;
        this._sumSq = 0;
        this._sumSqSpeech = 0;
        this._zeroCrossings = 0;
      }
    }

    const drop = Math.floor(this._readPos);
    if (drop > 0) {
      this._inBuf.copyWithin(0, drop, this._inLen);
      this._inLen -= drop;
      this._readPos -= drop;
    }

    return true;
  }
}

registerProcessor('${MIC_WORKLET_PROCESSOR_NAME}', RelayToneMicProcessor);
`;

export function createMicWorkletBlobUrl(): string {
  const blob = new Blob([MIC_WORKLET_SOURCE], { type: 'application/javascript' });
  return URL.createObjectURL(blob);
}
