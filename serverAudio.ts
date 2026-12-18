import type { WebSocket } from 'ws';

// Build ITU-T G.711 mu-law lookup tables for fast, exact conversion
const MULAW_TO_PCM16 = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const mu = ~i & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  MULAW_TO_PCM16[i] = sign ? -sample : sample;
}

const MULAW_BIAS = 0x84;
const MULAW_MAX = 0x7fff;

export function linearToMulawSample(sample: number): number {
  let sign = (sample >> 8) & 0x80;
  let s = sample < 0 ? -sample : sample;
  if (s > MULAW_MAX) s = MULAW_MAX;
  s += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest set bit
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function pcm16ToMulaw(samples: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = linearToMulawSample(samples[i]);
  }
  return out;
}

export function mulawToPcm16Buffer(mulaw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) {
    out.writeInt16LE(MULAW_TO_PCM16[mulaw[i]], i * 2);
  }
  return out;
}

export function pcm16BufferToWav(pcmBuffer: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

export function mulawBufferToWav(mulawBuf: Buffer): Buffer {
  return pcm16BufferToWav(mulawToPcm16Buffer(mulawBuf), 8000, 1);
}

export function isMulawBufferSilent(mulawBuf: Buffer, peakThreshold = 45): boolean {
  for (let i = 0; i < mulawBuf.length; i++) {
    const amp = MULAW_TO_PCM16[mulawBuf[i]];
    if (amp > peakThreshold || amp < -peakThreshold) {
      return false;
    }
  }
  return true;
}

export function parseWavInfo(wav: Buffer): {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
} | null {
  if (wav.length < 44 || wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= wav.length) {
    const chunkId = wav.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= wav.length) {
      channels = wav.readUInt16LE(bodyStart + 2) || 1;
      sampleRate = wav.readUInt32LE(bodyStart + 4) || 24000;
      bitsPerSample = wav.readUInt16LE(bodyStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLength = Math.min(chunkSize, Math.max(0, wav.length - bodyStart));
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) return null;
  return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
}

export function resamplePcm16Mono(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  if (fromRate === 24000 && toRate === 8000) {
    // Clean 3:1 box-averaged downsample for crisp 24kHz -> 8kHz telephony audio
    const outLen = Math.floor(samples.length / 3);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = i * 3;
      out[i] = Math.round((samples[idx] + samples[idx + 1] + samples[idx + 2]) / 3);
    }
    return out;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(samples.length - 1, idx + 1)] ?? s0;
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

export function wavOrPcmToMulaw8k(buf: Buffer, defaultSampleRate = 24000): Buffer {
  const wavInfo = parseWavInfo(buf);
  let rawPcm: Buffer;
  let sampleRate = defaultSampleRate;
  let channels = 1;

  if (wavInfo) {
    rawPcm = buf.subarray(wavInfo.dataOffset, wavInfo.dataOffset + wavInfo.dataLength);
    sampleRate = wavInfo.sampleRate;
    channels = wavInfo.channels;
  } else {
    rawPcm = buf;
  }

  const usableBytes = rawPcm.length - (rawPcm.length % (2 * channels));
  const frameCount = Math.floor(usableBytes / (2 * channels));
  const mono = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    if (channels === 1) {
      mono[i] = rawPcm.readInt16LE(i * 2);
    } else {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += rawPcm.readInt16LE((i * channels + c) * 2);
      }
      mono[i] = Math.round(sum / channels);
    }
  }

  const resampled = resamplePcm16Mono(mono, sampleRate, 8000);
  return pcm16ToMulaw(resampled);
}

export function sendMulawToTwilioStream(ws: WebSocket, streamSid: string, mulawBuf: Buffer): void {
  if (!streamSid || ws.readyState !== ws.OPEN || mulawBuf.length === 0) return;
  // 160 bytes = 20ms of 8kHz 8-bit mu-law audio per WebSocket message
  const chunkSize = 160;
  for (let offset = 0; offset < mulawBuf.length; offset += chunkSize) {
    const chunk = mulawBuf.subarray(offset, offset + chunkSize);
    ws.send(
      JSON.stringify({
        event: 'media',
        streamSid,
        media: { payload: chunk.toString('base64') },
      }),
    );
  }
}

export function clearTwilioStreamAudio(
  ws: WebSocket,
  streamSid: string,
  provider: 'twilio' | 'telnyx' = 'twilio',
): void {
  if (ws.readyState !== ws.OPEN) return;
  if (provider === 'telnyx') {
    ws.send(JSON.stringify(streamSid ? { event: 'clear', stream_id: streamSid } : { event: 'clear' }));
    return;
  }
  if (!streamSid) return;
  ws.send(JSON.stringify({ event: 'clear', streamSid }));
}

export function pcm24kChunkToMulaw8k(
  chunk: Buffer,
  state: { leftover: Buffer },
): Buffer {
  const combined = state.leftover.length > 0 ? Buffer.concat([state.leftover, chunk]) : chunk;
  // 24kHz 16-bit mono -> 3 samples = 6 bytes per 8kHz output sample
  const usableBytes = combined.length - (combined.length % 6);
  state.leftover = combined.subarray(usableBytes);
  if (usableBytes <= 0) return Buffer.alloc(0);

  const outSamples = usableBytes / 6;
  const int16Out = new Int16Array(outSamples);
  for (let i = 0; i < outSamples; i++) {
    const base = i * 6;
    const s0 = combined.readInt16LE(base);
    const s1 = combined.readInt16LE(base + 2);
    const s2 = combined.readInt16LE(base + 4);
    int16Out[i] = Math.round((s0 + s1 + s2) / 3);
  }
  return pcm16ToMulaw(int16Out);
}

export function applyMulawEdgeFade(
  mulawBuf: Buffer,
  options: { fadeInSamples?: number; fadeOutSamples?: number } = {},
): Buffer {
  if (mulawBuf.length === 0) return mulawBuf;
  const fadeInSamples = Math.min(mulawBuf.length, Math.max(0, options.fadeInSamples ?? 0));
  const fadeOutSamples = Math.min(mulawBuf.length, Math.max(0, options.fadeOutSamples ?? 0));
  if (fadeInSamples === 0 && fadeOutSamples === 0) return mulawBuf;

  const out = Buffer.from(mulawBuf);
  for (let i = 0; i < fadeInSamples; i++) {
    const gain = (i + 1) / (fadeInSamples + 1);
    const pcm = MULAW_TO_PCM16[out[i]];
    out[i] = linearToMulawSample(Math.round(pcm * gain));
  }
  const len = out.length;
  for (let i = 0; i < fadeOutSamples; i++) {
    const idx = len - 1 - i;
    const gain = (i + 1) / (fadeOutSamples + 1);
    const pcm = MULAW_TO_PCM16[out[idx]];
    out[idx] = linearToMulawSample(Math.round(pcm * gain));
  }
  return out;
}

export class TwilioStreamPacer {
  private readonly ws: WebSocket;
  private readonly streamSid: string;
  private readonly provider: 'twilio' | 'telnyx';
  private readonly frameQueue: Buffer[] = [];
  private remainder: Buffer = Buffer.alloc(0);
  private timer: ReturnType<typeof setInterval> | null = null;
  private nextFrameAtMs = 0;
  private lastSentAtMs = 0;
  private atIdleBoundary = true;
  private stopped = false;

  constructor(ws: WebSocket, streamSid: string, provider: 'twilio' | 'telnyx' = 'twilio') {
    this.ws = ws;
    this.streamSid = streamSid;
    this.provider = provider;
  }

  enqueue(mulawBuf: Buffer): void {
    if (this.stopped || (!this.streamSid && this.provider === 'twilio') || mulawBuf.length === 0) return;
    if (this.ws.readyState !== this.ws.OPEN) return;

    let inputBuf = mulawBuf;
    const isGenuineIdleStart =
      this.atIdleBoundary &&
      this.frameQueue.length === 0 &&
      this.remainder.length === 0 &&
      (this.lastSentAtMs === 0 || Date.now() - this.lastSentAtMs > 180);
    if (isGenuineIdleStart) {
      // Smooth 10ms (80 samples @ 8kHz) fade-in only when starting a fresh utterance from silence
      inputBuf = applyMulawEdgeFade(mulawBuf, { fadeInSamples: Math.min(80, mulawBuf.length) });
    }
    this.atIdleBoundary = false;

    const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, inputBuf]) : inputBuf;
    let offset = 0;
    while (offset + 160 <= combined.length) {
      this.frameQueue.push(combined.subarray(offset, offset + 160));
      offset += 160;
    }
    this.remainder = combined.subarray(offset);
    this.ensureRunning();
  }

  flushTail(): void {
    if (this.stopped || (!this.streamSid && this.provider === 'twilio')) return;
    this.atIdleBoundary = true;
    if (this.ws.readyState !== this.ws.OPEN) {
      this.remainder = Buffer.alloc(0);
      return;
    }
    if (this.remainder.length > 0) {
      const faded = applyMulawEdgeFade(this.remainder, {
        fadeOutSamples: Math.min(112, this.remainder.length),
      });
      const padded = Buffer.alloc(160, 0xff); // 0xff = silence in ITU-T G.711 mu-law
      faded.copy(padded, 0);
      this.remainder = Buffer.alloc(0);
      this.frameQueue.push(padded);
      this.ensureRunning();
      return;
    }
    if (this.frameQueue.length > 0) {
      const lastIdx = this.frameQueue.length - 1;
      const lastFrame = this.frameQueue[lastIdx];
      this.frameQueue[lastIdx] = applyMulawEdgeFade(lastFrame, {
        fadeOutSamples: Math.min(112, lastFrame.length),
      });
    }
  }

  getRemainingMs(): number {
    if (this.stopped) return 0;
    const totalBytes = this.frameQueue.length * 160 + this.remainder.length;
    return Math.ceil(totalBytes / 8); // 8kHz 8-bit mu-law = 8 bytes per ms
  }

  isTransmitting(): boolean {
    return !this.stopped && (this.frameQueue.length > 0 || this.remainder.length > 0);
  }

  isSendingOrWithinTail(tailMs: number): boolean {
    if (this.stopped) return false;
    if (this.isTransmitting()) return true;
    return this.lastSentAtMs > 0 && Date.now() - this.lastSentAtMs < tailMs;
  }

  getEchoGuardRemainingMs(tailMs: number): number {
    if (this.stopped) return 0;
    if (this.isTransmitting()) {
      return this.getRemainingMs() + tailMs;
    }
    if (this.lastSentAtMs > 0) {
      return Math.max(0, tailMs - (Date.now() - this.lastSentAtMs));
    }
    return 0;
  }

  clear(): void {
    this.frameQueue.length = 0;
    this.remainder = Buffer.alloc(0);
    this.lastSentAtMs = 0;
    this.atIdleBoundary = true;
    this.stopTimer();
    clearTwilioStreamAudio(this.ws, this.streamSid, this.provider);
  }

  stop(): void {
    this.stopped = true;
    this.frameQueue.length = 0;
    this.remainder = Buffer.alloc(0);
    this.lastSentAtMs = 0;
    this.atIdleBoundary = true;
    this.stopTimer();
  }

  private ensureRunning(): void {
    if (this.timer || this.stopped || this.frameQueue.length === 0) return;
    this.nextFrameAtMs = Date.now();
    this.pumpFrames();
    if (this.frameQueue.length > 0 && !this.stopped) {
      this.timer = setInterval(() => this.pumpFrames(), 20);
    }
  }

  private pumpFrames(): void {
    if (this.stopped || this.ws.readyState !== this.ws.OPEN) {
      this.stopTimer();
      this.frameQueue.length = 0;
      this.remainder = Buffer.alloc(0);
      this.atIdleBoundary = true;
      return;
    }
    const now = Date.now();
    let sent = 0;
    // Allow 4ms early wake-up tolerance on Node's 20ms interval timer so frames never double-skip
    while (this.frameQueue.length > 0 && now + 4 >= this.nextFrameAtMs && sent < 4) {
      const frame = this.frameQueue.shift()!;
      try {
        if (this.provider === 'telnyx') {
          this.ws.send(
            JSON.stringify({
              event: 'media',
              media: { payload: frame.toString('base64') },
            }),
          );
        } else {
          this.ws.send(
            JSON.stringify({
              event: 'media',
              streamSid: this.streamSid,
              media: { payload: frame.toString('base64') },
            }),
          );
        }
        this.lastSentAtMs = Date.now();
      } catch {
        this.stop();
        return;
      }
      this.nextFrameAtMs += 20;
      sent++;
    }
    if (now - this.nextFrameAtMs > 120) {
      this.nextFrameAtMs = now;
    }
    if (this.frameQueue.length === 0) {
      this.stopTimer();
    }
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

