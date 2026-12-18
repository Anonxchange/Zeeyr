import crypto from 'node:crypto';
import { GoogleGenAI, Type } from '@google/genai';
import { getSupabaseAdmin } from './serverSupabase.ts';

export const VOICE_SAMPLES_BUCKET = 'voice-samples';

export const VERIFICATION_SENTENCES = [
  'The morning ferry departs promptly at eight from the harbor pier.',
  'Please confirm the delivery schedule with our warehouse manager before noon.',
  'Customer support lines remain open until six every weekday evening.',
  'Golden sunlight reflected softly across the quiet mountain lake.',
  'Our engineering team verified every safety check before launch day.',
  'Every quarter we review call quality and regional network coverage.',
  'Fresh roasted coffee beans arrived at the corner market this morning.',
  'Clear communication builds lasting trust across distributed business teams.',
];

export const VOICE_CONSENT_STATEMENT =
  'I confirm this voice sample is my own voice (or I hold explicit legal authorization), and I consent to live AI voice conversion using this sample.';

export function pickRandomVerificationSentence(): string {
  const idx = crypto.randomInt(0, VERIFICATION_SENTENCES.length);
  return VERIFICATION_SENTENCES[idx];
}

export function extFromMimeType(mimeType: string): string {
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  if (clean.includes('wav')) return 'wav';
  if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3';
  if (clean.includes('ogg')) return 'ogg';
  if (clean.includes('mp4') || clean.includes('m4a') || clean.includes('aac')) return 'm4a';
  return 'webm';
}

export async function uploadPrivateVoiceFile(params: {
  userId: string;
  voiceId: string;
  kind: 'sample' | 'verification';
  buffer: Buffer;
  mimeType: string;
}): Promise<string> {
  const admin = getSupabaseAdmin();
  const ext = extFromMimeType(params.mimeType);
  const storagePath = `${params.userId}/${params.voiceId}/${params.kind}.${ext}`;
  const { error } = await admin.storage.from(VOICE_SAMPLES_BUCKET).upload(storagePath, params.buffer, {
    contentType: params.mimeType.split(';')[0].trim() || 'audio/webm',
    upsert: true,
  });
  if (error) {
    throw new Error(`Failed to store voice audio in private storage: ${error.message}`);
  }
  return storagePath;
}

export async function deletePrivateVoiceFiles(paths: Array<string | null | undefined>): Promise<void> {
  const cleanPaths = paths.filter((p): p is string => Boolean(p && p.trim()));
  if (cleanPaths.length === 0) return;
  const admin = getSupabaseAdmin();
  const { error } = await admin.storage.from(VOICE_SAMPLES_BUCKET).remove(cleanPaths);
  if (error) {
    throw new Error(`Failed to remove voice files from storage: ${error.message}`);
  }
}

export async function createSignedVoiceUrl(
  storagePath: string,
  expiresInSeconds = 3600,
): Promise<string> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin.storage
    .from(VOICE_SAMPLES_BUCKET)
    .createSignedUrl(storagePath, expiresInSeconds);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || 'Could not create signed URL for voice sample.');
  }
  return data.signedUrl;
}

export async function downloadPrivateVoiceFile(storagePath: string): Promise<Buffer> {
  const admin = getSupabaseAdmin();
  const { data, error } = await admin.storage.from(VOICE_SAMPLES_BUCKET).download(storagePath);
  if (error || !data) {
    throw new Error(error?.message || 'Could not download voice sample from private storage.');
  }
  const ab = await data.arrayBuffer();
  return Buffer.from(ab);
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

export function computePhraseMatchScore(expectedPhrase: string, spokenTranscript: string): number {
  const expectedWords = normalizeWords(expectedPhrase);
  const spokenSet = new Set(normalizeWords(spokenTranscript));
  if (expectedWords.length === 0) return 0;
  let matched = 0;
  for (const w of expectedWords) {
    if (spokenSet.has(w)) matched += 1;
  }
  return matched / expectedWords.length;
}

function parseWavPcm16(buf: Buffer): Int16Array | null {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  let offset = 12;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (id === 'fmt ' && chunkStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(chunkStart + 2);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (id === 'data') {
      dataStart = chunkStart;
      dataSize = Math.min(size, buf.length - chunkStart);
      break;
    }
    offset = chunkStart + size + (size % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16 || dataSize < 320) return null;
  const frameCount = Math.floor(dataSize / (2 * channels));
  const out = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(dataStart + (i * channels + c) * 2);
    }
    out[i] = Math.round(sum / channels);
  }
  return out;
}

function extractAcousticDescriptor(pcm: Int16Array): number[] {
  const bands = 16;
  const hist = new Array<number>(bands + 2).fill(0);
  const frameSize = 320;
  let activeFrames = 0;
  let zcrSum = 0;
  let rmsSum = 0;

  for (let start = 0; start + frameSize <= pcm.length; start += frameSize) {
    let energy = 0;
    let crossings = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = pcm[start + i] / 32768;
      energy += s * s;
      if (i > 0 && (pcm[start + i] >= 0) !== (pcm[start + i - 1] >= 0)) {
        crossings += 1;
      }
    }
    const rms = Math.sqrt(energy / frameSize);
    if (rms < 0.015) continue;
    activeFrames += 1;
    rmsSum += rms;
    zcrSum += crossings / frameSize;

    // Rough sub-band energy proxy via lag differences
    for (let b = 0; b < bands; b++) {
      const step = b + 1;
      let diffAcc = 0;
      for (let i = step; i < frameSize; i++) {
        diffAcc += Math.abs(pcm[start + i] - pcm[start + i - step]) / 32768;
      }
      hist[b] += diffAcc / frameSize;
    }
  }

  if (activeFrames === 0) return [];
  hist[bands] = (zcrSum / activeFrames) * 4;
  hist[bands + 1] = (rmsSum / activeFrames) * 2;
  const norm = Math.sqrt(hist.reduce((a, v) => a + v * v, 0)) || 1;
  return hist.map((v) => v / norm);
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export async function verifySpeakerMatch(params: {
  sampleBuffer: Buffer;
  sampleMime: string;
  liveBuffer: Buffer;
  liveMime: string;
  workerHttpUrl?: string;
  workerApiKey?: string;
  geminiApiKey?: string;
}): Promise<{ matched: boolean; score: number; method: string; reason?: string }> {
  // 1. Prefer real neural speaker-embedding verification on the GPU worker when available
  if (params.workerHttpUrl) {
    try {
      const resp = await fetch(`${params.workerHttpUrl.replace(/\/$/, '')}/verify-speaker`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(params.workerApiKey ? { Authorization: `Bearer ${params.workerApiKey}` } : {}),
        },
        body: JSON.stringify({
          sampleBase64: params.sampleBuffer.toString('base64'),
          sampleMime: params.sampleMime,
          liveBase64: params.liveBuffer.toString('base64'),
          liveMime: params.liveMime,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          matched?: boolean;
          score?: number;
          reason?: string;
        };
        if (typeof data.score === 'number') {
          return {
            matched: Boolean(data.matched ?? data.score >= 0.72),
            score: Number(data.score.toFixed(3)),
            method: 'worker-embedding',
            reason: data.reason,
          };
        }
      }
    } catch (err) {
      console.warn('Worker speaker verification fallback:', err instanceof Error ? err.message : err);
    }
  }

  // 2. Gemini multimodal speaker comparison (works on WebM/MP3/WAV)
  if (params.geminiApiKey) {
    try {
      const ai = new GoogleGenAI({ apiKey: params.geminiApiKey });
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: params.sampleMime.split(';')[0].trim() || 'audio/webm',
                data: params.sampleBuffer.toString('base64'),
              },
            },
            {
              inlineData: {
                mimeType: params.liveMime.split(';')[0].trim() || 'audio/webm',
                data: params.liveBuffer.toString('base64'),
              },
            },
            {
              text: 'Compare the speaker voice characteristics (pitch register, vocal tract timbre, cadence, resonance) between audio clip 1 and audio clip 2. Return JSON with sameSpeaker (boolean), similarityScore (0.0 to 1.0), and reason (short sentence). Only mark sameSpeaker true if both clips clearly belong to the same human speaker.',
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              sameSpeaker: { type: Type.BOOLEAN },
              similarityScore: { type: Type.NUMBER },
              reason: { type: Type.STRING },
            },
            required: ['sameSpeaker', 'similarityScore', 'reason'],
          },
        },
      });
      const parsed = JSON.parse((resp.text || '{}').trim()) as {
        sameSpeaker?: boolean;
        similarityScore?: number;
        reason?: string;
      };
      if (typeof parsed.similarityScore === 'number') {
        const score = Math.max(0, Math.min(1, parsed.similarityScore));
        const matched = Boolean(parsed.sameSpeaker && score >= 0.7);
        return {
          matched,
          score: Number(score.toFixed(3)),
          method: 'gemini-voice-match',
          reason: parsed.reason,
        };
      }
    } catch (err) {
      console.warn('Gemini speaker comparison fallback:', err instanceof Error ? err.message : err);
    }
  }

  // 3. Deterministic WAV acoustic descriptor fallback when WAV buffers are uploaded
  const pcmA = parseWavPcm16(params.sampleBuffer);
  const pcmB = parseWavPcm16(params.liveBuffer);
  if (pcmA && pcmB) {
    const descA = extractAcousticDescriptor(pcmA);
    const descB = extractAcousticDescriptor(pcmB);
    const sim = cosineSimilarity(descA, descB);
    return {
      matched: sim >= 0.85,
      score: Number(sim.toFixed(3)),
      method: 'wav-acoustic',
      reason:
        sim >= 0.85
          ? 'Acoustic profile matches reference sample.'
          : 'Acoustic profile did not match the reference sample.',
    };
  }

  return {
    matched: false,
    score: 0,
    method: 'unavailable',
    reason:
      'Speaker verification requires either the Seed-VC worker (/verify-speaker), GEMINI_API_KEY, or WAV audio inputs.',
  };
}
