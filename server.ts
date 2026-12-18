import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Modality, ThinkingLevel, Type, type LiveServerMessage } from '@google/genai';
import WebSocket, { WebSocketServer } from 'ws';
import {
  applyMulawEdgeFade,
  isMulawBufferSilent,
  mulawBufferToWav,
  mulawToPcm16Buffer,
  pcm16BufferToWav,
  pcm16ToMulaw,
  pcm24kChunkToMulaw8k,
  TwilioStreamPacer,
  wavOrPcmToMulaw8k,
} from './serverAudio.ts';
import {
  checkSupabaseMigrations,
  getSupabaseAdmin,
  getSupabaseUserClient,
  isSupabaseServerConfigured,
  runWithSupabaseAccessToken,
  verifySupabaseToken,
  type VerifiedSupabaseUser,
} from './serverSupabase.ts';
import {
  loadUserWorkspaceContext,
  requireWorkspaceAccess,
  signMediaStreamToken,
  verifyCarrierWebhookSignature,
  verifyMediaStreamToken,
  verifyUserOwnsCall,
  type AuthedWorkspaceRequest,
} from './serverSecurity.ts';
import { registerSupabaseDataRoutes } from './serverDataRoutes.ts';
import { createSignedVoiceUrl } from './serverVoiceVerify.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

type VerifiedUser = VerifiedSupabaseUser;

interface AuthedRequest extends Request {
  user?: VerifiedUser;
  accessToken?: string;
}

interface AudioClip {
  buffer: Buffer;
  mimeType: string;
  mulawBuffer?: Buffer;
  createdAt: number;
}

const clipStore = new Map<string, AudioClip>();
const CLIP_TTL_MS = 15 * 60 * 1000;

function pruneClips() {
  const now = Date.now();
  for (const [id, clip] of clipStore.entries()) {
    if (now - clip.createdAt > CLIP_TTL_MS) {
      clipStore.delete(id);
    }
  }
}

function storeClip(buffer: Buffer, mimeType: string, mulawBuffer?: Buffer): string {
  pruneClips();
  const clipId = crypto.randomBytes(12).toString('hex');
  clipStore.set(clipId, { buffer, mimeType, mulawBuffer, createdAt: Date.now() });
  return clipId;
}

interface InboundSmsEvent {
  id: string;
  fromPhone: string;
  toPhone: string;
  body: string;
  provider: string;
  providerMessageId: string;
  receivedAt: string;
}

interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  receivedAt: string;
}

interface CallStatusEvent {
  providerCallId: string;
  status: 'ringing' | 'active' | 'completed' | 'failed';
  rawStatus?: string;
  provider?: string;
}

interface PendingClipRef {
  clipId: string;
  metaToken?: string;
}

interface LiveCallRecord {
  status: 'ringing' | 'active' | 'completed' | 'failed';
  provider: 'telnyx' | 'twilio' | 'signalwire' | 'local-preview';
  direction: 'inbound' | 'outbound';
  fromPhone: string;
  toPhone: string;
  workspaceId?: string;
  ownerUserId?: string;
  callLogId?: string;
  pendingClipIds: string[];
  pendingClipTokens?: Record<string, string>;
  pendingDtmfDigits?: string;
  pendingOpeningAudioUrl?: string;
  pendingOpeningClipId?: string;
  pendingOpeningMetaToken?: string;
  twimlStarted?: boolean;
  retryTimer?: ReturnType<typeof setTimeout> | null;
  retryBaseUrl?: string;
  retryCount?: number;
  notFoundRetryCount?: number;
  notFoundPollCount?: number;
  initiatedAt?: number;
  lastRawStatus?: string;
  lastFailureDetail?: string;
  declined?: boolean;
  updatedAt: number;
}

function queuePendingClip(rec: LiveCallRecord, clipId: string, metaToken?: string) {
  if (!clipId) return;
  if (!rec.pendingClipIds.includes(clipId)) {
    rec.pendingClipIds.push(clipId);
  }
  if (metaToken) {
    rec.pendingClipTokens = rec.pendingClipTokens || {};
    rec.pendingClipTokens[clipId] = metaToken;
  }
}

function shiftPendingClip(rec: LiveCallRecord): PendingClipRef | null {
  const clipId = rec.pendingClipIds.shift();
  if (!clipId) return null;
  const metaToken = rec.pendingClipTokens?.[clipId];
  if (rec.pendingClipTokens) {
    delete rec.pendingClipTokens[clipId];
  }
  return { clipId, metaToken };
}

function queuePendingDtmf(rec: LiveCallRecord, digits: string) {
  if (!digits) return;
  rec.pendingDtmfDigits = `${rec.pendingDtmfDigits || ''}${digits}`.slice(-32);
  rec.updatedAt = Date.now();
}

function consumePendingDtmf(rec?: LiveCallRecord): string {
  if (!rec?.pendingDtmfDigits) return '';
  const d = rec.pendingDtmfDigits;
  rec.pendingDtmfDigits = '';
  return d;
}

function clearPendingRetry(rec?: LiveCallRecord) {
  if (!rec) return;
  if (rec.retryTimer) {
    clearTimeout(rec.retryTimer);
    rec.retryTimer = null;
  }
  rec.retryCount = 0;
  rec.notFoundRetryCount = 0;
}

const liveCallStore = new Map<string, LiveCallRecord>();

function pruneLiveCalls() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, rec] of liveCallStore.entries()) {
    if (rec.updatedAt < cutoff) {
      clearPendingRetry(rec);
      liveCallStore.delete(id);
    }
  }
}

const sseClients = new Set<{ res: Response; workspaceId: string; userId: string }>();

function broadcastInboundSms(event: InboundSmsEvent, workspaceId?: string) {
  const payload = `event: sms\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (workspaceId && client.workspaceId !== workspaceId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastIncomingCall(event: IncomingCallEvent, workspaceId?: string) {
  const payload = `event: incoming_call\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (workspaceId && client.workspaceId !== workspaceId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastCallStatus(event: CallStatusEvent, workspaceId?: string) {
  const payload = `event: call_status\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    if (workspaceId && client.workspaceId !== workspaceId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function findWorkspaceIdByPhone(phone: string): Promise<string | undefined> {
  if (!phone || !isSupabaseServerConfigured()) return undefined;
  const normalized = toE164Phone(phone) || phone.trim();
  try {
    const admin = getSupabaseAdmin();
    const { data: numRows } = await admin
      .from('phone_numbers')
      .select('workspace_id')
      .eq('status', 'active')
      .in('phone_number', [phone.trim(), normalized])
      .limit(1);
    if (numRows?.[0]?.workspace_id) {
      return String(numRows[0].workspace_id);
    }
    const { data: wsRows } = await admin
      .from('workspaces')
      .select('id')
      .in('phone_number', [phone.trim(), normalized])
      .limit(1);
    if (wsRows?.[0]?.id) {
      return String(wsRows[0].id);
    }
  } catch {
    // non-fatal lookup
  }
  return undefined;
}

async function persistCallStatusToDb(
  providerCallId: string,
  status: string,
  durationSec?: number,
): Promise<void> {
  if (!providerCallId || !isSupabaseServerConfigured()) return;
  try {
    const admin = getSupabaseAdmin();
    const patch: Record<string, unknown> = {
      status,
      updated_at: new Date().toISOString(),
    };
    if (typeof durationSec === 'number' && durationSec >= 0) {
      patch.duration_sec = Math.round(durationSec);
    }
    await admin.from('call_logs').update(patch).eq('provider_call_id', providerCallId);
  } catch {
    // non-fatal log update
  }
}

async function persistInboundSmsToDb(params: {
  workspaceId?: string;
  fromPhone: string;
  toPhone: string;
  body: string;
  provider: string;
  providerMessageId: string;
}): Promise<string | undefined> {
  if (!isSupabaseServerConfigured()) return params.workspaceId;
  try {
    const wsId = params.workspaceId || (await findWorkspaceIdByPhone(params.toPhone));
    if (!wsId) return undefined;
    const admin = getSupabaseAdmin();
    await admin.from('sms_messages').insert({
      workspace_id: wsId,
      contact_phone: params.fromPhone,
      contact_name: params.fromPhone,
      direction: 'inbound',
      body: params.body.slice(0, 1600),
      status: 'received',
      provider: params.provider,
      provider_message_id: params.providerMessageId,
      cost_cents: 0,
      handled_by_uid: '',
      handled_by_name: 'Inbound Webhook',
    });
    return wsId;
  } catch {
    return params.workspaceId;
  }
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!isSupabaseServerConfigured()) {
    res.status(503).json({
      error: 'Supabase configuration (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY) is missing.',
    });
    return;
  }
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const user = await verifySupabaseToken(token);
  if (!user) {
    res.status(401).json({ error: 'Valid Supabase session required.' });
    return;
  }
  req.user = user;
  req.accessToken = token;
  runWithSupabaseAccessToken(token, () => {
    next();
  });
}

type TelephonyCarrier = 'telnyx' | 'twilio' | 'signalwire';

let selectedTelephonyOverride: TelephonyCarrier | null = (() => {
  const envPref = (process.env.TELEPHONY_PROVIDER || '').trim().toLowerCase();
  return envPref === 'telnyx' || envPref === 'twilio' || envPref === 'signalwire' ? envPref : null;
})();

function normalizeTelephonyProviderChoice(value: unknown): TelephonyCarrier | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return cleaned === 'telnyx' || cleaned === 'twilio' || cleaned === 'signalwire' ? cleaned : null;
}

function serverDisplayLabel(provider?: TelephonyCarrier | null): string {
  if (provider === 'telnyx') return 'Call Server 1';
  if (provider === 'twilio') return 'Call Server 2';
  if (provider === 'signalwire') return 'Call Server 3';
  return 'Call Server';
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getSignalWireConfig(): {
  configured: boolean;
  projectId: string;
  apiToken: string;
  spaceHost: string;
  fromNumber: string;
  missing: string[];
  isPersonalAccessToken: boolean;
  invalidSpaceHost: boolean;
  invalidProjectIdFormat: boolean;
} {
  let projectId = stripWrappingQuotes(process.env.SIGNALWIRE_PROJECT_ID || '');
  let apiToken = stripWrappingQuotes(process.env.SIGNALWIRE_API_TOKEN || '');
  // If user accidentally swapped Project ID (UUID) and API Token (PT.../swapi_...), auto-correct
  if (projectId && apiToken && !UUID_REGEX.test(projectId) && UUID_REGEX.test(apiToken)) {
    const tmp = projectId;
    projectId = apiToken;
    apiToken = tmp;
  }
  const rawSpace = stripWrappingQuotes(process.env.SIGNALWIRE_SPACE_URL || '');
  let spaceHost = rawSpace
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .toLowerCase();
  if (spaceHost && !spaceHost.includes('.')) {
    spaceHost = `${spaceHost}.signalwire.com`;
  }
  const fromNumber = stripWrappingQuotes(process.env.SIGNALWIRE_FROM_NUMBER || '');
  const missing: string[] = [];
  if (!projectId) missing.push('SIGNALWIRE_PROJECT_ID');
  if (!apiToken) missing.push('SIGNALWIRE_API_TOKEN');
  if (!spaceHost) missing.push('SIGNALWIRE_SPACE_URL');
  if (!fromNumber) missing.push('SIGNALWIRE_FROM_NUMBER');
  const isPersonalAccessToken = /^(swpat_|pat_)/i.test(apiToken);
  const invalidSpaceHost =
    spaceHost === 'app.signalwire.com' ||
    spaceHost === 'api.signalwire.com' ||
    spaceHost === 'signalwire.com';
  const invalidProjectIdFormat = Boolean(projectId) && !UUID_REGEX.test(projectId);
  return {
    configured: Boolean(projectId && apiToken && spaceHost && fromNumber),
    projectId,
    apiToken,
    spaceHost,
    fromNumber,
    missing,
    isPersonalAccessToken,
    invalidSpaceHost,
    invalidProjectIdFormat,
  };
}

function getRvcConfig(): {
  configured: boolean;
  wsUrl: string;
  apiKey: string;
  error?: string;
} {
  const raw = stripWrappingQuotes(process.env.SEED_VC_WS_URL || process.env.RVC_WS_URL || '');
  const apiKey = stripWrappingQuotes(process.env.SEED_VC_API_KEY || process.env.RVC_API_KEY || '');
  if (!raw) {
    return {
      configured: false,
      wsUrl: '',
      apiKey,
      error: 'SEED_VC_WS_URL / RVC_WS_URL is not configured on the server.',
    };
  }
  let normalized = raw;
  if (/^https:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^https:\/\//i, 'wss://');
  } else if (/^http:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^http:\/\//i, 'ws://');
  } else if (!/^wss?:\/\//i.test(normalized)) {
    normalized = `wss://${normalized}`;
  }
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return {
        configured: false,
        wsUrl: '',
        apiKey,
        error: 'SEED_VC_WS_URL / RVC_WS_URL must use ws:// or wss:// (or https://).',
      };
    }
    const host = parsed.hostname.toLowerCase();
    if (host === '169.254.169.254' || host === 'metadata.google.internal' || host.startsWith('169.254.')) {
      return {
        configured: false,
        wsUrl: '',
        apiKey,
        error: 'SEED_VC_WS_URL host is not allowed.',
      };
    }
    return { configured: true, wsUrl: parsed.toString(), apiKey };
  } catch {
    return {
      configured: false,
      wsUrl: '',
      apiKey,
      error: 'SEED_VC_WS_URL / RVC_WS_URL is not a valid URL.',
    };
  }
}

function getDeepgramApiKey(): string {
  return stripWrappingQuotes(process.env.DEEPGRAM_API_KEY || '');
}

async function diagnoseSignalWireAuthError(
  sw: ReturnType<typeof getSignalWireConfig>,
  rawErrText: string,
  capability: 'voice' | 'sms',
): Promise<string> {
  if (sw.invalidSpaceHost) {
    return `Call Server 3 space URL (${sw.spaceHost}) must use your dedicated space hostname rather than a root portal host.`;
  }
  if (sw.isPersonalAccessToken) {
    return 'Call Server 3 API token must be a Project API Token (PT... or swapi_...) with Voice, Calling, Messaging, and Numbers permissions enabled.';
  }
  if (sw.invalidProjectIdFormat) {
    return 'Call Server 3 Project ID must be a valid project UUID.';
  }

  const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
  try {
    const acctResp = await fetch(
      `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
      {
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (acctResp.ok) {
      return `Call Server 3 connected to ${sw.spaceHost}, but rejected ${capability === 'voice' ? 'outbound calling' : 'SMS messaging'}. Verify Voice, Calling, Messaging, and Numbers permissions are enabled on your token.`;
    }
    if (acctResp.status === 404) {
      return `Call Server 3 space ${sw.spaceHost} responded, but Project ID ${sw.projectId.slice(0, 8)}… was not found there (404).`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'network error';
    return `Could not reach Call Server 3 host ${sw.spaceHost}: ${msg}.`;
  }

  const detail = rawErrText.trim() || 'Unauthorized';
  return `Call Server 3 rejected the credentials on ${sw.spaceHost} (${detail}). Verify your space host, Project ID, and Project API Token permissions.`;
}

interface LamlCallConfig {
  provider: 'twilio' | 'signalwire';
  label: 'Call Server 2' | 'Call Server 3';
  accountId: string;
  authToken: string;
  authHeader: string;
  accountsBaseUrl: string;
  fromNumber: string;
}

function getLamlCallConfig(callSid?: string): LamlCallConfig | null {
  const rec = callSid ? liveCallStore.get(callSid) : undefined;
  if (rec?.provider === 'telnyx' || (callSid && /^(v\d+:|call_)/i.test(callSid))) {
    return null;
  }

  const twSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const sw = getSignalWireConfig();

  const isTwilioSid = Boolean(callSid && callSid.startsWith('CA'));
  const isUuidSid = Boolean(callSid && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(callSid));

  const preferSignalWire =
    rec?.provider === 'signalwire' ||
    (isUuidSid && Boolean(sw.projectId && sw.apiToken && sw.spaceHost)) ||
    (!callSid && selectedTelephonyOverride === 'signalwire' && Boolean(sw.projectId && sw.apiToken && sw.spaceHost));

  if (preferSignalWire && sw.projectId && sw.apiToken && sw.spaceHost) {
    return {
      provider: 'signalwire',
      label: 'Call Server 3',
      accountId: sw.projectId,
      authToken: sw.apiToken,
      authHeader: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
      accountsBaseUrl: `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`,
      fromNumber: toE164Phone(sw.fromNumber) || sw.fromNumber,
    };
  }

  const preferTwilio =
    rec?.provider === 'twilio' ||
    isTwilioSid ||
    (!rec && !callSid && selectedTelephonyOverride === 'twilio');

  if (preferTwilio && twSid && twToken) {
    return {
      provider: 'twilio',
      label: 'Call Server 2',
      accountId: twSid,
      authToken: twToken,
      authHeader: `Basic ${Buffer.from(`${twSid}:${twToken}`).toString('base64')}`,
      accountsBaseUrl: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}`,
      fromNumber: process.env.TWILIO_FROM_NUMBER || '',
    };
  }

  if (!rec && !callSid) {
    if (twSid && twToken) {
      return {
        provider: 'twilio',
        label: 'Call Server 2',
        accountId: twSid,
        authToken: twToken,
        authHeader: `Basic ${Buffer.from(`${twSid}:${twToken}`).toString('base64')}`,
        accountsBaseUrl: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}`,
        fromNumber: process.env.TWILIO_FROM_NUMBER || '',
      };
    }
    if (sw.projectId && sw.apiToken && sw.spaceHost) {
      return {
        provider: 'signalwire',
        label: 'Call Server 3',
        accountId: sw.projectId,
        authToken: sw.apiToken,
        authHeader: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
        accountsBaseUrl: `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`,
        fromNumber: toE164Phone(sw.fromNumber) || sw.fromNumber,
      };
    }
  }

  return null;
}

const carrierOwnedNumbersCache = new Map<
  TelephonyCarrier,
  { numbers: string[]; expiresAt: number }
>();

async function fetchCarrierOwnedNumbersList(carrier: TelephonyCarrier): Promise<string[]> {
  const cached = carrierOwnedNumbersCache.get(carrier);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.numbers;
  }
  const found = new Set<string>();
  try {
    if (carrier === 'telnyx') {
      const apiKey = (process.env.TELNYX_API_KEY || '').trim();
      const envFrom = toE164Phone(process.env.TELNYX_FROM_NUMBER || '');
      if (envFrom) found.add(envFrom);
      if (apiKey) {
        const resp = await fetch('https://api.telnyx.com/v2/phone_numbers?page[size]=50', {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(3500),
        });
        if (resp.ok) {
          const json = (await resp.json()) as { data?: Array<{ phone_number?: string }> };
          for (const n of json.data || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
      }
    } else if (carrier === 'twilio') {
      const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      const envFrom = toE164Phone(process.env.TWILIO_FROM_NUMBER || '');
      if (envFrom) found.add(envFrom);
      if (sid && token) {
        const resp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers.json?PageSize=50`,
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
            },
            signal: AbortSignal.timeout(3500),
          },
        );
        if (resp.ok) {
          const json = (await resp.json()) as {
            incoming_phone_numbers?: Array<{ phone_number?: string }>;
          };
          for (const n of json.incoming_phone_numbers || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
      }
    } else if (carrier === 'signalwire') {
      const sw = getSignalWireConfig();
      const envFrom = toE164Phone(sw.fromNumber || '');
      if (envFrom) found.add(envFrom);
      if (sw.projectId && sw.apiToken && sw.spaceHost) {
        const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        const [lamlResp, relayResp] = await Promise.all([
          fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json?PageSize=50`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(3500) },
          ).catch(() => null),
          fetch(`https://${sw.spaceHost}/api/relay/rest/phone_numbers?page_size=50`, {
            headers: { Authorization: authHeader, Accept: 'application/json' },
            signal: AbortSignal.timeout(3500),
          }).catch(() => null),
        ]);
        if (lamlResp?.ok) {
          const json = (await lamlResp.json()) as {
            incoming_phone_numbers?: Array<{ phone_number?: string }>;
          };
          for (const n of json.incoming_phone_numbers || []) {
            const e164 = toE164Phone(n.phone_number || '');
            if (e164) found.add(e164);
          }
        }
        if (relayResp?.ok) {
          const json = (await relayResp.json()) as { data?: Array<{ number?: string }> };
          for (const n of json.data || []) {
            const e164 = toE164Phone(n.number || '');
            if (e164) found.add(e164);
          }
        }
      }
    }
  } catch {
    // non-fatal carrier number lookup failure
  }
  const numbers = Array.from(found);
  carrierOwnedNumbersCache.set(carrier, { numbers, expiresAt: Date.now() + 60_000 });
  return numbers;
}

async function resolveCarrierFromNumber(
  carrier: TelephonyCarrier,
  requestedFromE164: string,
): Promise<string> {
  const sw = getSignalWireConfig();
  const envFrom =
    carrier === 'telnyx'
      ? toE164Phone(process.env.TELNYX_FROM_NUMBER || '')
      : carrier === 'twilio'
        ? toE164Phone(process.env.TWILIO_FROM_NUMBER || '')
        : toE164Phone(sw.fromNumber || '');

  if (requestedFromE164 && envFrom && requestedFromE164 === envFrom) {
    return requestedFromE164;
  }

  const ownedOnTarget = await fetchCarrierOwnedNumbersList(carrier);
  if (requestedFromE164 && ownedOnTarget.includes(requestedFromE164)) {
    return requestedFromE164;
  }

  if (envFrom || ownedOnTarget.length > 0) {
    return envFrom || ownedOnTarget[0] || '';
  }

  return requestedFromE164 || '';
}

interface TelnyxConnectionLookup {
  connectionId: string;
  source: 'secret' | 'auto' | 'missing';
  appName: string;
  outboundProfileId: string;
  phoneNumberId: string;
  phoneNumberAssignedConnectionId: string;
  callControlAppCount: number;
  errorMessage: string;
  checkedAt: number;
}

let cachedTelnyxConnection: TelnyxConnectionLookup | null = null;

function getEffectiveTelnyxConnectionIdSync(): string {
  const fromEnv = (process.env.TELNYX_CONNECTION_ID || '').trim();
  if (fromEnv) return fromEnv;
  return cachedTelnyxConnection?.connectionId || '';
}

async function resolveTelnyxConnectionId(
  baseUrlOverride?: string,
  forceRefresh = false,
): Promise<TelnyxConnectionLookup> {
  const fromEnv = (process.env.TELNYX_CONNECTION_ID || '').trim();
  const apiKey = (process.env.TELNYX_API_KEY || '').trim();

  if (fromEnv && !apiKey) {
    return {
      connectionId: fromEnv,
      source: 'secret',
      appName: '',
      outboundProfileId: '',
      phoneNumberId: '',
      phoneNumberAssignedConnectionId: fromEnv,
      callControlAppCount: 0,
      errorMessage: '',
      checkedAt: Date.now(),
    };
  }

  if (!apiKey) {
    const empty: TelnyxConnectionLookup = {
      connectionId: '',
      source: 'missing',
      appName: '',
      outboundProfileId: '',
      phoneNumberId: '',
      phoneNumberAssignedConnectionId: '',
      callControlAppCount: 0,
      errorMessage: '',
      checkedAt: Date.now(),
    };
    cachedTelnyxConnection = empty;
    return empty;
  }

  if (!forceRefresh && cachedTelnyxConnection) {
    const ttl = cachedTelnyxConnection.connectionId ? 120_000 : 20_000;
    if (Date.now() - cachedTelnyxConnection.checkedAt < ttl) {
      return cachedTelnyxConnection;
    }
  }

  const rawFrom = (process.env.TELNYX_FROM_NUMBER || '').trim();
  const normalizedFrom = toE164Phone(rawFrom);

  let apps: Array<{
    id?: string;
    application_name?: string;
    active?: boolean;
    webhook_event_url?: string;
    outbound?: { outbound_voice_profile_id?: string | null };
  }> = [];
  let errorMessage = '';

  try {
    const appsResp = await fetch('https://api.telnyx.com/v2/call_control_applications?page[size]=25', {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(4500),
    });
    if (appsResp.ok) {
      const appsJson = (await appsResp.json()) as {
        data?: Array<{
          id?: string;
          application_name?: string;
          active?: boolean;
          webhook_event_url?: string;
          outbound?: { outbound_voice_profile_id?: string | null };
        }>;
      };
      apps = Array.isArray(appsJson.data) ? appsJson.data : [];
    } else {
      errorMessage = `Call Server 1 returned HTTP ${appsResp.status} while checking voice applications.`;
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : 'Unable to reach Call Server 1.';
  }

  let phoneNumberId = '';
  let phoneNumberAssignedConnectionId = '';
  if (normalizedFrom) {
    try {
      const phoneResp = await fetch(
        `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(normalizedFrom)}`,
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(4500),
        },
      );
      if (phoneResp.ok) {
        const phoneJson = (await phoneResp.json()) as {
          data?: Array<{ id?: string; phone_number?: string; connection_id?: string }>;
        };
        const match = Array.isArray(phoneJson.data) ? phoneJson.data[0] : undefined;
        if (match) {
          phoneNumberId = match.id || '';
          phoneNumberAssignedConnectionId = match.connection_id || '';
        }
      }
    } catch {
      // ignore non-fatal phone lookup failure
    }
  }

  const webhookHint = (baseUrlOverride || '').trim().replace(/\/+$/, '');
  const matchedEnvApp = fromEnv ? apps.find((a) => a.id && a.id === fromEnv) : undefined;
  const matchedNumberApp = phoneNumberAssignedConnectionId
    ? apps.find((a) => a.id && a.id === phoneNumberAssignedConnectionId)
    : undefined;
  const matchedWebhookApp =
    apps.find(
      (a) =>
        a.active !== false &&
        a.id &&
        typeof a.webhook_event_url === 'string' &&
        (webhookHint
          ? a.webhook_event_url.includes(webhookHint)
          : a.webhook_event_url.includes('/api/webhooks/telnyx/call')),
    ) ||
    apps.find((a) => a.active !== false && a.id) ||
    apps.find((a) => Boolean(a.id));

  const chosenApp = matchedEnvApp || matchedNumberApp || matchedWebhookApp;
  const finalConnId = fromEnv || chosenApp?.id || '';
  const result: TelnyxConnectionLookup = {
    connectionId: finalConnId,
    source: fromEnv ? 'secret' : chosenApp?.id ? 'auto' : 'missing',
    appName: chosenApp?.application_name || '',
    outboundProfileId: chosenApp?.outbound?.outbound_voice_profile_id || '',
    phoneNumberId,
    phoneNumberAssignedConnectionId: phoneNumberAssignedConnectionId || (fromEnv ? fromEnv : ''),
    callControlAppCount: apps.length,
    errorMessage,
    checkedAt: Date.now(),
  };
  cachedTelnyxConnection = result;
  return result;
}

async function assignTelnyxOutboundVoiceProfile(
  apiKey: string,
  connectionId: string,
  explicitProfileId?: string,
  baseUrlOverride?: string,
): Promise<{ ok: boolean; profileId: string; error?: string }> {
  let targetProfileId = (explicitProfileId || process.env.TELNYX_OUTBOUND_PROFILE_ID || '').trim();

  if (!targetProfileId) {
    try {
      const profilesResp = await fetch('https://api.telnyx.com/v2/outbound_voice_profiles?page[size]=25', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4500),
      });
      if (profilesResp.ok) {
        const profilesJson = (await profilesResp.json()) as {
          data?: Array<{ id?: string; name?: string; enabled?: boolean }>;
        };
        const list = Array.isArray(profilesJson.data) ? profilesJson.data : [];
        const picked =
          list.find((p) => p.enabled !== false && Boolean(p.id)) || list.find((p) => Boolean(p.id));
        targetProfileId = picked?.id || '';
      }
    } catch {
      // ignore lookup errors; handled below
    }
  }

  if (!targetProfileId) {
    return {
      ok: false,
      profileId: '',
      error: 'No Outbound Voice Profile found on Call Server 1. Enter a Profile ID or create one in your server console.',
    };
  }

  try {
    const appResp = await fetch(
      `https://api.telnyx.com/v2/call_control_applications/${encodeURIComponent(connectionId)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4500),
      },
    );
    if (!appResp.ok) {
      const errText = await appResp.text();
      return { ok: false, profileId: '', error: `Could not read Call Server 1 voice app: ${errText}` };
    }
    const appJson = (await appResp.json()) as {
      data?: {
        application_name?: string;
        webhook_event_url?: string;
        outbound?: Record<string, unknown>;
      };
    };
    const appData = appJson.data || {};
    const patchBody: Record<string, unknown> = {
      application_name: appData.application_name || 'RelayTone Voice',
      outbound: {
        ...(appData.outbound || {}),
        outbound_voice_profile_id: targetProfileId,
      },
    };
    const webhookUrl =
      appData.webhook_event_url ||
      (baseUrlOverride && baseUrlOverride.startsWith('https://')
        ? `${baseUrlOverride.replace(/\/+$/, '')}/api/webhooks/telnyx/call`
        : '');
    if (webhookUrl) {
      patchBody.webhook_event_url = webhookUrl;
    }

    const patchResp = await fetch(
      `https://api.telnyx.com/v2/call_control_applications/${encodeURIComponent(connectionId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(patchBody),
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!patchResp.ok) {
      const errText = await patchResp.text();
      return {
        ok: false,
        profileId: '',
        error: `Call Server 1 rejected Outbound Profile update: ${errText}`,
      };
    }

    if (cachedTelnyxConnection && cachedTelnyxConnection.connectionId === connectionId) {
      cachedTelnyxConnection = {
        ...cachedTelnyxConnection,
        outboundProfileId: targetProfileId,
        checkedAt: Date.now(),
      };
    }
    return { ok: true, profileId: targetProfileId };
  } catch (err) {
    return {
      ok: false,
      profileId: '',
      error: err instanceof Error ? err.message : 'Unable to attach Call Server 1 Outbound Profile.',
    };
  }
}

function getProviderStatus(baseUrlOverride?: string, requestedProvider?: TelephonyCarrier | null) {
  const hasTelnyxApiKey = Boolean((process.env.TELNYX_API_KEY || '').trim());
  const hasTelnyxFromNumber = Boolean((process.env.TELNYX_FROM_NUMBER || '').trim());
  const effectiveTelnyxConnectionId = getEffectiveTelnyxConnectionIdSync();
  const hasTelnyxConnectionId = Boolean(effectiveTelnyxConnectionId);
  const hasTelnyxSms = hasTelnyxApiKey && hasTelnyxFromNumber;
  const hasTelnyx = hasTelnyxSms && hasTelnyxConnectionId;
  const hasTwilio = Boolean(
    process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER,
  );
  const sw = getSignalWireConfig();
  const hasSignalwire = sw.configured;

  const preferredTelephony = requestedProvider ?? selectedTelephonyOverride;
  const selectedTelephonyProvider: TelephonyCarrier | null =
    preferredTelephony ||
    (hasTelnyx ? 'telnyx' : hasTwilio ? 'twilio' : hasSignalwire ? 'signalwire' : null);

  let activeTelephonyProvider: TelephonyCarrier | null = null;
  if (preferredTelephony === 'telnyx') {
    activeTelephonyProvider = hasTelnyx ? 'telnyx' : null;
  } else if (preferredTelephony === 'twilio') {
    activeTelephonyProvider = hasTwilio ? 'twilio' : null;
  } else if (preferredTelephony === 'signalwire') {
    activeTelephonyProvider = hasSignalwire ? 'signalwire' : null;
  } else if (hasTelnyx) {
    activeTelephonyProvider = 'telnyx';
  } else if (hasTwilio) {
    activeTelephonyProvider = 'twilio';
  } else if (hasSignalwire) {
    activeTelephonyProvider = 'signalwire';
  }

  const hasFish = Boolean(process.env.FISH_AUDIO_API_KEY);
  const hasCartesia = Boolean(process.env.CARTESIA_API_KEY);
  const hasEleven = Boolean(process.env.ELEVENLABS_API_KEY);
  const hasSelfHosted = Boolean(process.env.SELF_HOSTED_TTS_URL);
  const preferredVoice = (process.env.VOICE_CLONE_PROVIDER || '').toLowerCase();

  let activeVoiceProvider: string = 'gemini-voice-design';
  if (preferredVoice === 'fish-audio' && hasFish) activeVoiceProvider = 'fish-audio';
  else if (preferredVoice === 'cartesia' && hasCartesia) activeVoiceProvider = 'cartesia';
  else if (preferredVoice === 'elevenlabs' && hasEleven) activeVoiceProvider = 'elevenlabs';
  else if (preferredVoice === 'self-hosted' && hasSelfHosted) activeVoiceProvider = 'self-hosted';
  else if (hasFish) activeVoiceProvider = 'fish-audio';
  else if (hasCartesia) activeVoiceProvider = 'cartesia';
  else if (hasSelfHosted) activeVoiceProvider = 'self-hosted';
  else if (hasEleven) activeVoiceProvider = 'elevenlabs';

  const publicBase = (
    baseUrlOverride ||
    process.env.PUBLIC_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL' ? process.env.APP_URL : '')
  )
    .trim()
    .replace(/\/+$/, '');

  const telnyxConnectionSource: 'secret' | 'auto' | 'missing' = (
    process.env.TELNYX_CONNECTION_ID || ''
  ).trim()
    ? 'secret'
    : effectiveTelnyxConnectionId
      ? 'auto'
      : 'missing';

  const numberForCarrier = (carrier: TelephonyCarrier | null): string => {
    if (carrier === 'telnyx') return process.env.TELNYX_FROM_NUMBER || '';
    if (carrier === 'twilio') return process.env.TWILIO_FROM_NUMBER || '';
    if (carrier === 'signalwire') return sw.fromNumber || '';
    return '';
  };

  return {
    telephonyConfigured: hasTelnyx || hasTwilio || hasSignalwire,
    telnyxConfigured: hasTelnyx,
    telnyxSmsConfigured: hasTelnyxSms,
    telnyxApiKeyConfigured: hasTelnyxApiKey,
    telnyxFromNumberConfigured: hasTelnyxFromNumber,
    telnyxConnectionIdConfigured: hasTelnyxConnectionId,
    telnyxConnectionSource,
    telnyxAppName: cachedTelnyxConnection?.appName || '',
    telnyxOutboundProfileAssigned: Boolean(cachedTelnyxConnection?.outboundProfileId),
    telnyxCallControlAppCount: cachedTelnyxConnection?.callControlAppCount ?? 0,
    telnyxNumberLinked: Boolean(
      effectiveTelnyxConnectionId &&
        cachedTelnyxConnection?.phoneNumberAssignedConnectionId &&
        cachedTelnyxConnection.phoneNumberAssignedConnectionId === effectiveTelnyxConnectionId,
    ),
    telnyxConnectionError: cachedTelnyxConnection?.errorMessage || '',
    twilioConfigured: hasTwilio,
    signalwireConfigured: hasSignalwire,
    signalwireFromNumber: sw.fromNumber,
    signalwireMissingFields: sw.missing,
    telnyxFromNumber: process.env.TELNYX_FROM_NUMBER || '',
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
    selectedTelephonyProvider,
    activeTelephonyProvider,
    fromNumber: numberForCarrier(activeTelephonyProvider) || numberForCarrier(selectedTelephonyProvider),
    voiceCloneConfigured: hasFish || hasCartesia || hasEleven || hasSelfHosted,
    activeVoiceProvider,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    deepgramConfigured: Boolean(getDeepgramApiKey()),
    speechToSpeechAvailable: hasEleven,
    rvcConfigured: getRvcConfig().configured,
    seedVcConfigured: getRvcConfig().configured,
    rvcWsUrlConfigured: getRvcConfig().configured,
    websocketEnabled: true,
    webhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/sms` : '/api/webhooks/telnyx/sms',
    webhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/sms` : '/api/webhooks/twilio/sms',
    webhookUrlSignalwire: publicBase ? `${publicBase}/api/webhooks/signalwire/sms` : '/api/webhooks/signalwire/sms',
    callWebhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/call` : '/api/webhooks/telnyx/call',
    callWebhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/call` : '/api/webhooks/twilio/call',
    callWebhookUrlSignalwire: publicBase ? `${publicBase}/api/webhooks/signalwire/call` : '/api/webhooks/signalwire/call',
  };
}

let cachedReachability: { url: string; reachable: boolean; message: string; expiresAt: number } | null = null;

async function probePublicWebhookUrl(baseUrl: string): Promise<{ reachable: boolean; message: string }> {
  if (!baseUrl || baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.')) {
    return {
      reachable: false,
      message:
        'Localhost URLs cannot receive external call server webhooks. Publish the app or set PUBLIC_BASE_URL, or use Audio Test mode.',
    };
  }
  if (cachedReachability && cachedReachability.url === baseUrl && cachedReachability.expiresAt > Date.now()) {
    return { reachable: cachedReachability.reachable, message: cachedReachability.message };
  }
  try {
    const resp = await fetch(`${baseUrl}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    const loc = resp.headers.get('location') || '';
    let result: { reachable: boolean; message: string };
    if (resp.status === 200) {
      result = { reachable: true, message: '' };
    } else if (loc.includes('__cookie_check') || baseUrl.includes('ais-dev-')) {
      result = {
        reachable: false,
        message:
          'This private session URL requires sign-in, so external call servers cannot reach your voice stream yet. Switch Call Routing to Audio Test here, or Publish the app (or set PUBLIC_BASE_URL) for live phone calls.',
      };
    } else {
      result = {
        reachable: false,
        message: `Call servers could not reach ${baseUrl} (HTTP ${resp.status}). Check your published URL or PUBLIC_BASE_URL.`,
      };
    }
    cachedReachability = { url: baseUrl, ...result, expiresAt: Date.now() + 60_000 };
    return result;
  } catch (err) {
    const result = {
      reachable: false,
      message: `Could not reach public server URL (${baseUrl}): ${err instanceof Error ? err.message : 'network error'}.`,
    };
    cachedReachability = { url: baseUrl, ...result, expiresAt: Date.now() + 20_000 };
    return result;
  }
}

function normalizePhone(raw: string): string {
  return raw.replace(/[^\d+]/g, '');
}

function toE164Phone(raw: string, referenceFromNumber?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (hasPlus) {
    return `+${digits}`;
  }
  if (digits.startsWith('00') && digits.length > 6) {
    return `+${digits.slice(2)}`;
  }
  const refDigits = (referenceFromNumber || '').replace(/\D/g, '');
  const isNanpRef = !refDigits || (refDigits.length === 11 && refDigits.startsWith('1'));
  if (digits.length === 10 && isNanpRef) {
    return `+1${digits}`;
  }
  if (digits.startsWith('0') && refDigits) {
    const nationalLen = digits.length - 1;
    const ccLen = refDigits.length - nationalLen;
    if (ccLen >= 1 && ccLen <= 3 && nationalLen >= 7) {
      return `+${refDigits.slice(0, ccLen)}${digits.slice(1)}`;
    }
  }
  return `+${digits}`;
}

function isValidPhone(phone: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phone);
}

function getBaseUrl(req: { headers: http.IncomingHttpHeaders; protocol?: string }): string {
  if (process.env.PUBLIC_BASE_URL && process.env.PUBLIC_BASE_URL.trim()) {
    return process.env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
  }
  if (process.env.RENDER_EXTERNAL_URL && process.env.RENDER_EXTERNAL_URL.trim()) {
    return process.env.RENDER_EXTERNAL_URL.trim().replace(/\/+$/, '');
  }
  const rawProto = ((req.headers['x-forwarded-proto'] as string) || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const rawHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '')
    .split(',')[0]
    .trim();
  const isPublicCustomHost =
    Boolean(rawHost) &&
    !rawHost.startsWith('localhost') &&
    !rawHost.startsWith('127.') &&
    !rawHost.startsWith('ais-dev-');
  if (isPublicCustomHost) {
    const scheme = rawProto === 'http' ? 'https' : rawProto || 'https';
    return `${scheme}://${rawHost}`.replace(/\/+$/, '');
  }
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  return `${rawProto || 'https'}://${rawHost || 'localhost:3000'}`.replace(/\/+$/, '');
}

async function synthesizeVoiceClip(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; mulawBuffer?: Buffer; provider: string; estimatedCostCents: number }> {
  const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = params;
  const charCount = text.length;

  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const providerText = formatTtsTextForProvider(text, 'fish-audio');
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: providerText,
        reference_id: voiceId,
        format: 'wav',
        sample_rate: 24000,
        latency: 'balanced',
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Fish Audio TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
      provider: 'fish-audio',
      estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)),
    };
  }

  if (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY && voiceId) {
    const cartesiaKey = stripWrappingQuotes(process.env.CARTESIA_API_KEY);
    const sonic3Text = formatTtsTextForProvider(text, 'cartesia', 'sonic-3');
    let resp = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: {
        'X-API-Key': cartesiaKey,
        'Cartesia-Version': '2025-04-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: 'sonic-3',
        transcript: sonic3Text,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
      }),
    });
    if (!resp.ok && (resp.status === 400 || resp.status === 404 || resp.status === 422)) {
      const sonic2Text = formatTtsTextForProvider(text, 'cartesia', 'sonic-2');
      resp = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: {
          'X-API-Key': cartesiaKey,
          'Cartesia-Version': '2024-11-13',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: 'sonic-2',
          transcript: sonic2Text,
          voice: { mode: 'id', id: voiceId },
          output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
        }),
      });
    }
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Cartesia TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const providerText = formatTtsTextForProvider(text, 'elevenlabs');
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: providerText,
          model_id: 'eleven_flash_v2_5',
        }),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`ElevenLabs TTS failed (${resp.status}): ${errText}`);
    }
    const mulawBuf = Buffer.from(await resp.arrayBuffer());
    const wavBuf = pcm16BufferToWav(mulawToPcm16Buffer(mulawBuf), 8000);
    return {
      buffer: wavBuf,
      mimeType: 'audio/wav',
      mulawBuffer: mulawBuf,
      provider: 'elevenlabs',
      estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL) {
    const providerText = formatTtsTextForProvider(text, 'self-hosted');
    const targetUrl = new URL('/tts', process.env.SELF_HOSTED_TTS_URL).toString();
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: providerText, voice_id: voiceId || 'owner' }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Self-hosted TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      provider: 'self-hosted',
      estimatedCostCents: 0,
    };
  }

  const dgKey = getDeepgramApiKey();
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);

  if (!hasGeminiKey && !dgKey) {
    throw new Error('Speech synthesis credentials are missing in server configuration.');
  }

  if (dgKey && (Date.now() < geminiTtsCooldownUntil || !hasGeminiKey)) {
    return synthesizeDeepgramAuraClip({ text, baseVoiceName });
  }

  const chosenVoice =
    baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(baseVoiceName)
      ? baseVoiceName
      : 'Charon';

  const hasLaughter = /\[laughter\]/i.test(text);
  const ttsModels = hasLaughter
    ? (['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] as const)
    : (['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const);
  let ttsResp: Awaited<ReturnType<typeof ttsAi.models.generateContent>> | null = null;
  let lastTtsErr: unknown = null;

  for (const modelName of ttsModels) {
    try {
      const modelText = formatTtsTextForProvider(
        text,
        'gemini-voice-design',
        modelName === 'gemini-3.8-flash-tts' ? 'gemini-flash' : 'gemini-lite',
      );
      // Fast failover when Deepgram Aura-2 is available instead of stalling on multi-second retries
      const maxRetries = dgKey ? 0 : 2;
      ttsResp = await withGeminiRetry(
        () =>
          ttsAi.models.generateContent({
            model: modelName,
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: modelText,
                    speechMetadata: {
                      style: stylePrompt || 'Warm, clear, conversational business owner tone',
                    },
                  } as { text: string },
                ],
              },
            ],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: chosenVoice },
                },
              },
            },
          }),
        maxRetries,
      );
      if (ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data) {
        break;
      }
    } catch (err) {
      lastTtsErr = err;
      if (isTransientGeminiError(err)) {
        geminiTtsCooldownUntil = Date.now() + 90_000;
        if (dgKey) {
          console.warn('Gemini TTS transient spike; routing speech through Deepgram Aura-2.');
          return synthesizeDeepgramAuraClip({ text, baseVoiceName });
        }
      } else {
        throw err;
      }
    }
  }

  const base64Audio = ttsResp?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    if (dgKey) {
      geminiTtsCooldownUntil = Date.now() + 90_000;
      return synthesizeDeepgramAuraClip({ text, baseVoiceName });
    }
    if (lastTtsErr) throw lastTtsErr;
    throw new Error('Voice synthesis did not return an audio payload.');
  }
  const rawBuf = Buffer.from(base64Audio, 'base64');
  const wavBuffer = ensurePlayableWavBuffer(rawBuf);
  return {
    buffer: wavBuffer,
    mimeType: 'audio/wav',
    mulawBuffer: wavOrPcmToMulaw8k(wavBuffer, 24000),
    provider: 'gemini-voice-design',
    estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
  };
}

let geminiTtsCooldownUntil = 0;
let geminiSttCooldownUntil = 0;

function mapBaseVoiceToDeepgramAura(baseVoiceName?: string): { primary: string; fallback: string } {
  switch (baseVoiceName) {
    case 'Fenrir':
      return { primary: 'aura-2-apollo-en', fallback: 'aura-zeus-en' };
    case 'Puck':
      return { primary: 'aura-2-zeus-en', fallback: 'aura-helios-en' };
    case 'Kore':
      return { primary: 'aura-2-thalia-en', fallback: 'aura-asteria-en' };
    case 'Zephyr':
      return { primary: 'aura-2-andromeda-en', fallback: 'aura-luna-en' };
    case 'Charon':
    default:
      return { primary: 'aura-2-orion-en', fallback: 'aura-orion-en' };
  }
}

async function synthesizeDeepgramAuraClip(params: {
  text: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; mulawBuffer?: Buffer; provider: string; estimatedCostCents: number }> {
  const dgKey = getDeepgramApiKey();
  if (!dgKey) {
    throw new Error('DEEPGRAM_API_KEY is not configured.');
  }
  const dgText = formatTtsTextForProvider(params.text, 'deepgram') || params.text.trim();
  const { primary, fallback } = mapBaseVoiceToDeepgramAura(params.baseVoiceName);
  const models = [primary, fallback, 'aura-asteria-en'];
  let lastErr = 'Deepgram Aura TTS failed.';

  for (const model of models) {
    const resp = await fetch(
      `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=linear16&container=wav&sample_rate=24000`,
      {
        method: 'POST',
        headers: {
          Authorization: `Token ${dgKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: dgText }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    if (resp.ok) {
      const rawBuf = Buffer.from(await resp.arrayBuffer());
      const wavBuffer = ensurePlayableWavBuffer(rawBuf);
      return {
        buffer: wavBuffer,
        mimeType: 'audio/wav',
        mulawBuffer: wavOrPcmToMulaw8k(wavBuffer, 24000),
        provider: 'deepgram-aura',
        estimatedCostCents: Number(((params.text.length / 1000) * 3.0).toFixed(3)),
      };
    }
    const errText = await resp.text().catch(() => '');
    lastErr = `Deepgram Aura TTS failed (${resp.status}): ${errText}`;
    if (resp.status !== 400 && resp.status !== 404 && resp.status !== 422) {
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|temporarily/i.test(msg);
}

function formatFriendlyError(err: unknown, fallback: string): { status: number; message: string } {
  if (isTransientGeminiError(err)) {
    return {
      status: 503,
      message: 'Voice AI is temporarily busy. Please try again in a few seconds.',
    };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : fallback,
  };
}

async function withGeminiRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientGeminiError(err) || attempt === retries) {
        throw err;
      }
      const delayMs = 450 * (attempt + 1) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

function computePcm16Rms(pcmBuf: Buffer): number {
  const sampleCount = Math.floor(pcmBuf.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcmBuf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / sampleCount);
}

const ASR_HALLUCINATION_EXACT = new Set([
  'thank you for watching',
  'thanks for watching',
  'subtitles by',
  'captions by',
  'amara org',
  'blank audio',
  'no speech',
  'background noise',
  'unintelligible',
  'inaudible',
]);

const LAUGH_TOKEN_PLACEHOLDER = '__RELAYTONE_LAUGH__';
const EXPLICIT_LAUGH_TAG_RE =
  /\[(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?|snicker(?:s|ing)?)\]|\((?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?|snicker(?:s|ing)?)\)|<(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?)>|\*(?:laughter|laugh(?:s|ing)?|giggle(?:s|ing)?|chuckle(?:s|ing)?)\*/gi;
const VERBAL_LAUGH_BURST_RE =
  /(?:^|[\s,!?])(?:ha(?:\s*[.,]?\s*ha)+|he(?:\s*[.,]?\s*he)+|hi(?:\s*[.,]?\s*hi)+|haha+|hehe+|hihi+)(?=$|[\s.,!?])/gi;
const SHORT_NOISE_HALLUCINATION_RE =
  /^(?:he'?s|he’s|hes|he|his|she'?s|she’s|shes|it'?s|it’s|its|uh+|um+|hm+|mm+|ah+|oh|huh|the|a|an)$/i;

function sanitizeTranscriptPhrase(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const withLaughMarker = raw.replace(EXPLICIT_LAUGH_TAG_RE, ` ${LAUGH_TOKEN_PLACEHOLDER} `);
  const stripped = withLaughMarker
    .replace(/\[[^\]]{1,40}\]/g, ' ')
    .replace(/\([^)]{1,40}\)/g, ' ')
    .replace(/<[^>]{1,40}>/g, ' ')
    .replace(/\*[^*]{1,30}\*/g, ' ')
    .replace(new RegExp(LAUGH_TOKEN_PLACEHOLDER, 'g'), '[laughter]')
    .replace(/(?:\[laughter\][\s,.!?]*){2,}/gi, '[laughter] ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  if (/^\[laughter\]$/i.test(stripped)) return '[laughter]';
  const normalized = stripped
    .replace(/\[laughter\]/gi, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) {
    return /\[laughter\]/i.test(stripped) ? '[laughter]' : '';
  }
  if (ASR_HALLUCINATION_EXACT.has(normalized)) return '';
  if (normalized.length <= 1 && !/^[ia0-9]$/i.test(normalized)) return '';
  return stripped;
}

function formatTtsTextForProvider(
  rawText: string,
  voiceProvider: string,
  variant?: 'sonic-3' | 'sonic-2' | 'gemini-flash' | 'gemini-lite',
): string {
  const cleaned = rawText.trim();
  if (!cleaned) return '';

  if (voiceProvider === 'cartesia') {
    if (variant === 'sonic-2') {
      return cleaned
        .replace(/\[laughter\]/gi, 'Haha!')
        .replace(/\s+/g, ' ')
        .trim();
    }
    // Cartesia Sonic-3 natively supports [laughter] inline; anchor standalone laughs so Sonic-3 never emits 0 bytes
    const formatted = cleaned
      .replace(EXPLICIT_LAUGH_TAG_RE, ' [laughter] ')
      .replace(VERBAL_LAUGH_BURST_RE, ' [laughter]')
      .replace(/(?:\[laughter\][\s,.!?]*){2,}/gi, '[laughter] ')
      .replace(/\s+/g, ' ')
      .trim();
    return /^\[laughter\]$/i.test(formatted) ? 'Haha, [laughter]' : formatted;
  }

  if (voiceProvider === 'gemini-voice-design') {
    if (variant === 'gemini-flash') {
      const formatted = cleaned
        .replace(/\[laughter\]/gi, '<laugh>')
        .replace(/\s+/g, ' ')
        .trim();
      return /^<laugh>$/i.test(formatted) ? 'Haha! <laugh>' : formatted;
    }
    return cleaned
      .replace(/\[laughter\]/gi, 'Haha!')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ElevenLabs, Fish Audio, and self-hosted voices respond naturally to "Haha!" without speaking brackets
  return cleaned
    .replace(/\[laughter\]/gi, 'Haha!')
    .replace(/\s+/g, ' ')
    .trim();
}

interface DeepgramWordInfo {
  word?: string;
  punctuated_word?: string;
  confidence?: number;
}

interface DeepgramAlternativeInfo {
  transcript?: string;
  confidence?: number;
  words?: DeepgramWordInfo[];
}

function cleanDeepgramAlternative(alt: DeepgramAlternativeInfo | undefined): string {
  const rawTranscript = (alt?.transcript || '').trim();
  if (!rawTranscript) return '';

  const words = Array.isArray(alt?.words) ? alt.words : [];
  if (words.length > 0) {
    const tokens = words
      .map((w) => ({
        text: (w.punctuated_word || w.word || '').trim(),
        bare: (w.word || w.punctuated_word || '').replace(/[^\p{L}\p{N}'’]/gu, '').toLowerCase(),
        confidence: typeof w.confidence === 'number' ? w.confidence : alt?.confidence ?? 1,
      }))
      .filter((t) => t.text.length > 0);

    if (tokens.length > 0) {
      // Preserve genuine laugh/giggle syllables (e.g. "Ha ha", "He he", "hehehe") before noise filtering
      if (
        (tokens.length >= 2 &&
          tokens.every((t) => /^(?:ha+|he+|hi+|haha+|hehe+|hihi+)$/i.test(t.bare))) ||
        (tokens.length === 1 && /^(?:haha+|hehe+|hihi+)$/i.test(tokens[0].bare))
      ) {
        return '[laughter]';
      }

      // Drop isolated breath/chuckle hallucinations like low-confidence "he's", "he", "uh", "the"
      if (tokens.length <= 2 && tokens.every((t) => SHORT_NOISE_HALLUCINATION_RE.test(t.bare))) {
        const maxConf = Math.max(...tokens.map((t) => t.confidence));
        const hasPronounNoise = tokens.some((t) => /^(?:he'?s|he’s|hes|he|his|she'?s|she’s|shes|it'?s|it’s|its)$/i.test(t.bare));
        if (tokens.length === 1 && (maxConf < (hasPronounNoise ? 0.90 : 0.72))) {
          return '';
        }
        if (tokens.length === 2 && hasPronounNoise && maxConf < 0.76) {
          return '';
        }
      }

      // Drop single ultra-low-confidence background clicks/breaths
      if (tokens.length === 1 && tokens[0].confidence < 0.54) {
        return '';
      }

      // Trim spurious low-confidence leading/trailing hallucination tokens like "he's" attached to a real sentence
      while (
        tokens.length >= 2 &&
        SHORT_NOISE_HALLUCINATION_RE.test(tokens[0].bare) &&
        tokens[0].confidence < 0.62
      ) {
        tokens.shift();
      }
      while (
        tokens.length >= 2 &&
        SHORT_NOISE_HALLUCINATION_RE.test(tokens[tokens.length - 1].bare) &&
        tokens[tokens.length - 1].confidence < 0.58
      ) {
        tokens.pop();
      }

      const rebuilt = tokens.map((t) => t.text).join(' ').trim();
      return sanitizeTranscriptPhrase(rebuilt);
    }
  }

  const altConf = typeof alt?.confidence === 'number' ? alt.confidence : 1;
  const bareWords = rawTranscript
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (
    bareWords.length === 1 &&
    SHORT_NOISE_HALLUCINATION_RE.test(bareWords[0]) &&
    altConf < 0.88
  ) {
    return '';
  }
  if (bareWords.length <= 1 && altConf < 0.54) {
    return '';
  }
  return sanitizeTranscriptPhrase(rawTranscript);
}

const TRANSCRIPT_PHRASE_EQUIVALENTS: Array<[RegExp, string]> = [
  [/\b(?:i'm|i’m)\b/g, 'i am'],
  [/\b(?:you're|you’re)\b/g, 'you are'],
  [/\b(?:we're|we’re)\b/g, 'we are'],
  [/\b(?:they're|they’re)\b/g, 'they are'],
  [/\b(?:it's|it’s)\b/g, 'it is'],
  [/\b(?:that's|that’s)\b/g, 'that is'],
  [/\b(?:what's|what’s)\b/g, 'what is'],
  [/\b(?:there's|there’s)\b/g, 'there is'],
  [/\b(?:here's|here’s)\b/g, 'here is'],
  [/\b(?:who's|who’s)\b/g, 'who is'],
  [/\b(?:let's|let’s)\b/g, 'let us'],
  [/\b(?:i'll|i’ll)\b/g, 'i will'],
  [/\b(?:you'll|you’ll)\b/g, 'you will'],
  [/\b(?:we'll|we’ll)\b/g, 'we will'],
  [/\b(?:they'll|they’ll)\b/g, 'they will'],
  [/\b(?:he'll|he’ll)\b/g, 'he will'],
  [/\b(?:she'll|she’ll)\b/g, 'she will'],
  [/\b(?:it'll|it’ll)\b/g, 'it will'],
  [/\b(?:i've|i’ve)\b/g, 'i have'],
  [/\b(?:you've|you’ve)\b/g, 'you have'],
  [/\b(?:we've|we’ve)\b/g, 'we have'],
  [/\b(?:they've|they’ve)\b/g, 'they have'],
  [/\b(?:i'd|i’d)\b/g, 'i would'],
  [/\b(?:you'd|you’d)\b/g, 'you would'],
  [/\b(?:we'd|we’d)\b/g, 'we would'],
  [/\b(?:they'd|they’d)\b/g, 'they would'],
  [/\b(?:can't|can’t|cannot)\b/g, 'can not'],
  [/\b(?:won't|won’t)\b/g, 'will not'],
  [/\b(?:don't|don’t)\b/g, 'do not'],
  [/\b(?:didn't|didn’t)\b/g, 'did not'],
  [/\b(?:doesn't|doesn’t)\b/g, 'does not'],
  [/\b(?:isn't|isn’t)\b/g, 'is not'],
  [/\b(?:aren't|aren’t)\b/g, 'are not'],
  [/\b(?:wasn't|wasn’t)\b/g, 'was not'],
  [/\b(?:weren't|weren’t)\b/g, 'were not'],
  [/\b(?:haven't|haven’t)\b/g, 'have not'],
  [/\b(?:hasn't|hasn’t)\b/g, 'has not'],
  [/\b(?:couldn't|couldn’t)\b/g, 'could not'],
  [/\b(?:wouldn't|wouldn’t)\b/g, 'would not'],
  [/\b(?:shouldn't|shouldn’t)\b/g, 'should not'],
  [/\bgonna\b/g, 'going to'],
  [/\bwanna\b/g, 'want to'],
  [/\bgotta\b/g, 'got to'],
  [/\bok\b/g, 'okay'],
  [/\b(?:yeah|yep)\b/g, 'yes'],
  [/\bsec\b/g, 'second'],
  [/\bmin\b/g, 'minute'],
  [/\b0\b/g, 'zero'],
  [/\b1\b/g, 'one'],
  [/\b2\b/g, 'two'],
  [/\b3\b/g, 'three'],
  [/\b4\b/g, 'four'],
  [/\b5\b/g, 'five'],
  [/\b6\b/g, 'six'],
  [/\b7\b/g, 'seven'],
  [/\b8\b/g, 'eight'],
  [/\b9\b/g, 'nine'],
  [/\b10\b/g, 'ten'],
];

function normalizeTranscriptWords(text: string): string {
  if (!text) return '';
  let normalized = text.toLowerCase();
  for (const [pattern, replacement] of TRANSCRIPT_PHRASE_EQUIVALENTS) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingSpokenPrefix(chunk: string, alreadySpokenNorm: string): string {
  const trimmed = chunk.trim();
  const prefixNorm = alreadySpokenNorm.trim();
  if (!trimmed || !prefixNorm) return trimmed;

  const prefixWords = prefixNorm.split(' ').filter(Boolean);
  if (prefixWords.length === 0) return trimmed;

  const rawTokens = trimmed.split(/\s+/);
  const tokenWordPairs: Array<{ word: string; rawIndex: number }> = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tokenNorm = normalizeTranscriptWords(rawTokens[i]);
    if (!tokenNorm) continue;
    for (const w of tokenNorm.split(' ')) {
      if (w) tokenWordPairs.push({ word: w, rawIndex: i });
    }
  }

  const maxOffset = prefixWords.length >= 3 && tokenWordPairs.length > prefixWords.length ? 1 : 0;
  for (let offset = 0; offset <= maxOffset; offset++) {
    if (tokenWordPairs.length < offset + prefixWords.length) continue;
    let matched = true;
    for (let i = 0; i < prefixWords.length; i++) {
      if (tokenWordPairs[offset + i].word !== prefixWords[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const lastMatchedRawIdx = tokenWordPairs[offset + prefixWords.length - 1].rawIndex;
      return rawTokens
        .slice(lastMatchedRawIdx + 1)
        .join(' ')
        .replace(/^[,.;:!?\-—]+\s*/, '')
        .trim();
    }
  }

  return trimmed;
}

function mergeTranscriptChunk(existing: string, incoming: string): string {
  const e = existing.trim();
  const i = incoming.trim();
  if (!e) return i;
  if (!i) return e;

  const eNorm = normalizeTranscriptWords(e);
  const iNorm = normalizeTranscriptWords(i);
  if (!iNorm) return e;
  if (!eNorm) return i;

  if (eNorm === iNorm) {
    return i.length >= e.length ? i : e;
  }
  if (iNorm.startsWith(`${eNorm} `)) {
    return i;
  }
  if (eNorm.endsWith(` ${iNorm}`)) {
    return e;
  }

  const eWords = eNorm.split(' ');
  const iWords = iNorm.split(' ');
  const maxOverlap = Math.min(eWords.length, iWords.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let j = 0; j < k; j++) {
      if (eWords[eWords.length - k + j] !== iWords[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const remainder = stripLeadingSpokenPrefix(i, iWords.slice(0, k).join(' '));
      return remainder ? `${e} ${remainder}`.trim() : e;
    }
  }

  return `${e} ${i}`.trim();
}

async function transcribeWithDeepgramRest(safeMime: string, audioBase64: string): Promise<string> {
  const dgKey = getDeepgramApiKey();
  if (!dgKey) {
    throw new Error('DEEPGRAM_API_KEY is not configured.');
  }
  const audioBuf = Buffer.from(audioBase64, 'base64');
  const resp = await fetch(
    'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&punctuate=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Token ${dgKey}`,
        'Content-Type': safeMime || 'audio/wav',
      },
      body: new Uint8Array(audioBuf),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Deepgram STT failed (${resp.status}): ${errText}`);
  }
  const json = (await resp.json().catch(() => ({}))) as {
    results?: {
      channels?: Array<{
        alternatives?: Array<DeepgramAlternativeInfo>;
      }>;
    };
  };
  const alt = json.results?.channels?.[0]?.alternatives?.[0];
  return sanitizeTranscriptPhrase(cleanDeepgramAlternative(alt) || (alt?.transcript || '').trim());
}

async function transcribeAudioWithFallback(safeMime: string, audioBase64: string): Promise<string> {
  const dgKey = getDeepgramApiKey();
  if (dgKey && (Date.now() < geminiSttCooldownUntil || !process.env.GEMINI_API_KEY)) {
    return transcribeWithDeepgramRest(safeMime, audioBase64);
  }

  const prompt =
    'Transcribe ONLY clear, intentional human speech word-for-word with natural punctuation. If the speaker laughs, giggles, or chuckles, output [laughter]. Do NOT guess or invent words like "he\'s", "it\'s", or pronouns from breathing, sighs, static, clicks, speaker echo, or background noise—return an empty string if there is no speech or laughter.';
  let lastErr: unknown;

  try {
    const resp = await withGeminiRetry(
      () =>
        ttsAi.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
          },
        }),
      dgKey ? 0 : 2,
    );
    return sanitizeTranscriptPhrase((resp.text || '').trim().slice(0, 1500));
  } catch (err) {
    lastErr = err;
    if (isTransientGeminiError(err)) {
      geminiSttCooldownUntil = Date.now() + 90_000;
      if (dgKey) {
        return transcribeWithDeepgramRest(safeMime, audioBase64);
      }
    } else {
      console.warn('gemini-3.5-transcribe fallback:', err instanceof Error ? err.message : err);
    }
  }

  for (const modelName of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const) {
    try {
      const resp = await withGeminiRetry(
        () =>
          ai.models.generateContent({
            model: modelName,
            contents: {
              parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
            },
            ...(modelName === 'gemini-4-hydrogen'
              ? { config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } }
              : {}),
          }),
        dgKey ? 0 : 2,
      );
      return sanitizeTranscriptPhrase((resp.text || '').trim().slice(0, 1500));
    } catch (err) {
      lastErr = err;
      if (isTransientGeminiError(err)) {
        geminiSttCooldownUntil = Date.now() + 90_000;
        if (dgKey) {
          return transcribeWithDeepgramRest(safeMime, audioBase64);
        }
      } else {
        throw err;
      }
    }
  }

  throw lastErr || new Error('Audio transcription failed.');
}

function ensurePlayableWavBuffer(buf: Buffer): Buffer {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    return buf;
  }
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

interface SpeechClipMeta {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}

function getClipSigningKey(): string {
  return (
    process.env.CLIP_SIGNING_SECRET ||
    process.env.SEED_VC_API_KEY ||
    process.env.SIGNALWIRE_API_TOKEN ||
    process.env.TWILIO_AUTH_TOKEN ||
    process.env.TELNYX_API_KEY ||
    process.env.GEMINI_API_KEY ||
    'relaytone-stateless-clip-key'
  );
}

function signTelnyxStreamSecret(): string {
  return crypto
    .createHmac('sha256', getClipSigningKey())
    .update('telnyx-media-stream')
    .digest('base64url')
    .slice(0, 24);
}

function verifyTelnyxStreamSecret(sig: string): boolean {
  if (!sig) return false;
  const expected = signTelnyxStreamSecret();
  if (sig.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function isPstnCallId(callSid: string): boolean {
  return Boolean(callSid && callSid !== 'local' && !callSid.startsWith('sim_'));
}

function signClipMeta(meta: SpeechClipMeta): string {
  try {
    const key = getClipSigningKey();
    const candidates: SpeechClipMeta[] = [
      {
        text: meta.text.slice(0, 600),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.voiceId ? { voiceId: meta.voiceId } : {}),
        ...(meta.stylePrompt ? { stylePrompt: meta.stylePrompt.slice(0, 260) } : {}),
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
      {
        text: meta.text.slice(0, 450),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.voiceId ? { voiceId: meta.voiceId } : {}),
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
      {
        text: meta.text.slice(0, 220),
        voiceProvider: meta.voiceProvider || 'gemini-voice-design',
        ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
      },
    ];
    for (const candidate of candidates) {
      const payloadB64 = Buffer.from(JSON.stringify(candidate), 'utf8').toString('base64url');
      if (payloadB64.length <= 1200) {
        const sig = crypto
          .createHmac('sha256', key)
          .update(payloadB64)
          .digest('base64url')
          .slice(0, 16);
        return `${payloadB64}.${sig}`;
      }
    }
    return '';
  } catch {
    return '';
  }
}

function verifySignedClipMeta(token: string): SpeechClipMeta | null {
  try {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payloadB64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto
      .createHmac('sha256', getClipSigningKey())
      .update(payloadB64)
      .digest('base64url')
      .slice(0, 16);
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SpeechClipMeta;
    if (!parsed?.text || typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAudioUrl(
  baseUrl: string,
  clipId: string,
  mimeType: string,
  metaToken?: string,
  forTelephony = true,
): string {
  const ext = mimeType === 'audio/mpeg' ? '.mp3' : '.wav';
  const params = new URLSearchParams();
  if (forTelephony) params.set('tel', '1');
  if (metaToken) params.set('t', metaToken);
  const qs = params.toString();
  return `${baseUrl}/api/audio/${clipId}${ext}${qs ? `?${qs}` : ''}`;
}

interface TwilioLiveStream {
  callSid: string;
  streamSid: string;
  ws: WebSocket;
  pacer: TwilioStreamPacer;
  openingClipId?: string;
  bidirectional: boolean;
}

interface BrowserLiveSession {
  callSid: string;
  baseUrl: string;
  ws: WebSocket;
  engine: 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream';
  voiceProvider: string;
  voiceId: string;
  stylePrompt: string;
  baseVoiceName: string;
  mode: 'pstn' | 'local-preview';
  monitorSelf: boolean;
  echoGuardEnabled: boolean;
  userMicSpeaking: boolean;
  lastMicAudioAt: number;
  outboundEchoGuardUntil: number;
  ttsInFlightCount: number;
  geminiSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null;
  connectingGeneration: number | null;
  sttGeneration: number;
  pendingPcmQueue: string[];
  pendingRawPcmChunks: Buffer[];
  pendingRawPcmBytes: number;
  pendingTextBuffer: string;
  latestInterimText: string;
  turnSpokenNorm: string;
  turnSpokenLocked: boolean;
  turnAudioSent: boolean;
  seenTurnCompleteSinceAudio: boolean;
  pendingTurnReset: boolean;
  turnEndedAt: number;
  fallbackTranscribing?: boolean;
  dgWs: WebSocket | null;
  dgConnecting: boolean;
  dgReady: boolean;
  dgDisabled: boolean;
  dgTier: 'flux' | 'nova-3' | 'nova-2';
  dgModelIndex: number;
  dgFluxTurnActive: boolean;
  dgFluxTurnIndex: number | null;
  dgSpokenTurnIndices: Set<number>;
  dgEagerWarmSent: boolean;
  dgReconnectAttempts: number;
  dgReconnectTimer: ReturnType<typeof setTimeout> | null;
  dgFatalError: boolean;
  dgTurnConsumedNorm: string;
  dgTurnLastTranscript: string;
  dgPendingPcmQueue: Buffer[];
  dgFinalBuffer: string;
  dgFinalizePending: boolean;
  dgAudioSinceFlush: boolean;
  dgWaitSpokenWords: string[];
  dgWaitSpokenAt: number;
  lastDeepgramSpokenNorm: string;
  lastDeepgramSpokenAt: number;
  dgKeepAliveTimer: ReturnType<typeof setInterval> | null;
  dgFlushTimer: ReturnType<typeof setTimeout> | null;
  dgFinalWaitTimer: ReturnType<typeof setTimeout> | null;
  dgKeyterms: string[];
  dgLanguage: string;
  cartesiaBridge: CartesiaLiveBridge | null;
  elevenLabsBridge: ElevenLabsLiveBridge | null;
  deepgramAuraBridge: DeepgramAuraLiveBridge | null;
  rvcWs: WebSocket | null;
  rvcConnecting: boolean;
  rvcReady: boolean;
  rvcWorkerReady: boolean;
  rvcConversionFailed: boolean;
  rvcWatchdogTimer: ReturnType<typeof setTimeout> | null;
  rvcInitWatchdogTimer: ReturnType<typeof setTimeout> | null;
  rvcReconnectAttempts: number;
  rvcReconnectTimer: ReturnType<typeof setTimeout> | null;
  rvcPitchShift: number;
  rvcF0Condition: boolean;
  rvcPendingChunks: Buffer[];
  rvcActiveBurst: boolean;
  rvcBurstTimer: ReturnType<typeof setTimeout> | null;
  rvcReferenceAudioUrl?: string;
  workspaceId?: string;
  ownerUserId?: string;
  ttsChain: Promise<void>;
  synthesisEpoch: number;
  activeTtsAbort: AbortController | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  finalWaitTimer: ReturnType<typeof setTimeout> | null;
  turnResetTimer: ReturnType<typeof setTimeout> | null;
  sentNotice: boolean;
  closed: boolean;
}

const twilioLiveStreams = new Map<string, TwilioLiveStream>();
const browserLiveSessions = new Map<string, BrowserLiveSession>();

function markOutboundEchoGuard(callSid: string, tailMs = 220): void {
  if (!callSid) return;
  const session = browserLiveSessions.get(callSid);
  if (!session || session.closed || session.mode !== 'pstn') return;
  const twilioStream = twilioLiveStreams.get(callSid);
  const pacerGuardMs = twilioStream ? twilioStream.pacer.getEchoGuardRemainingMs(tailMs) : tailMs;
  const targetUntil = Date.now() + Math.max(tailMs, pacerGuardMs);
  if (targetUntil > session.outboundEchoGuardUntil) {
    session.outboundEchoGuardUntil = targetUntil;
  }
}

function shouldSuppressCallerReturn(callSid: string, rawMulaw?: Buffer): boolean {
  if (!callSid) return false;
  const session = browserLiveSessions.get(callSid);
  if (!session || session.closed || session.mode !== 'pstn' || !session.echoGuardEnabled) {
    return false;
  }
  const twilioStream = twilioLiveStreams.get(callSid);
  if (twilioStream?.pacer.isTransmitting()) {
    return true;
  }
  const now = Date.now();
  const withinShortTail = twilioStream?.pacer.isSendingOrWithinTail(160) ?? false;
  if (withinShortTail) {
    return true;
  }
  if (now < session.outboundEchoGuardUntil || twilioStream?.pacer.isSendingOrWithinTail(220)) {
    if (rawMulaw && !isMulawBufferSilent(rawMulaw, 620)) {
      return false;
    }
    return true;
  }
  return false;
}

function consumeSpokenPrefixWords(rawText: string, spokenWords: string[]): string {
  const trimmed = rawText.trim();
  if (!trimmed || spokenWords.length === 0) return trimmed;
  const rawTokens = trimmed.split(/\s+/);
  const tokenWordPairs: Array<{ word: string; rawIndex: number }> = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tokenNorm = normalizeTranscriptWords(rawTokens[i]);
    if (!tokenNorm) continue;
    for (const w of tokenNorm.split(' ')) {
      if (w) tokenWordPairs.push({ word: w, rawIndex: i });
    }
  }
  if (tokenWordPairs.length === 0) return '';

  // Try matching incoming words as a prefix/continuation anywhere inside spokenWords (handles split Finalize chunks)
  let matchedCount = 0;
  for (let start = 0; start < spokenWords.length; start++) {
    let k = 0;
    while (
      k < tokenWordPairs.length &&
      start + k < spokenWords.length &&
      tokenWordPairs[k].word === spokenWords[start + k]
    ) {
      k++;
    }
    if (k === tokenWordPairs.length || (start === 0 && k >= Math.min(2, spokenWords.length))) {
      if (k > matchedCount) {
        matchedCount = k;
        if (k === tokenWordPairs.length) {
          // Consume matched words up through start+k so trailing split chunks still get matched
          spokenWords.splice(0, start + k);
          return '';
        }
      }
    }
  }
  if (matchedCount > 0) {
    const nextRawIdx = tokenWordPairs[matchedCount - 1].rawIndex + 1;
    spokenWords.splice(0, spokenWords.length);
    return rawTokens
      .slice(nextRawIdx)
      .join(' ')
      .replace(/^[,.;:!?\-—]+\s*/, '')
      .trim();
  }
  return trimmed;
}

function emitMulawChunkToTargets(params: {
  callSid: string;
  mulawChunk: Buffer;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
}): boolean {
  const { callSid, mulawChunk, browserWs, sendPreviewToBrowser } = params;
  if (mulawChunk.length === 0) return false;

  let sentToTwilio = false;
  const twilioStream = callSid ? twilioLiveStreams.get(callSid) : undefined;
  if (
    twilioStream &&
    twilioStream.bidirectional &&
    twilioStream.streamSid &&
    twilioStream.ws.readyState === twilioStream.ws.OPEN
  ) {
    twilioStream.pacer.enqueue(mulawChunk);
    sentToTwilio = true;
    markOutboundEchoGuard(callSid, 220);
  }

  const targetBrowserWs =
    browserWs || (callSid ? browserLiveSessions.get(callSid)?.ws : undefined);
  if (
    sendPreviewToBrowser &&
    targetBrowserWs &&
    targetBrowserWs.readyState === targetBrowserWs.OPEN
  ) {
    targetBrowserWs.send(
      JSON.stringify({
        type: 'preview_audio',
        mulawBase64: mulawChunk.toString('base64'),
      }),
    );
  }
  return sentToTwilio;
}

function flushTwilioStreamTail(callSid: string): void {
  const twilioStream = callSid ? twilioLiveStreams.get(callSid) : undefined;
  if (twilioStream?.bidirectional) {
    twilioStream.pacer.flushTail();
    markOutboundEchoGuard(callSid, 220);
  }
}

interface CartesiaContextEntry {
  voiceId: string;
  onChunk: (mulawChunk: Buffer) => void;
  onEndTurn?: () => void;
  bytesSent: number;
  waiter: {
    continueTurn: boolean;
    settled: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  } | null;
}

interface CartesiaLiveBridge {
  warmUp: () => void;
  sendClause: (params: {
    text: string;
    voiceId: string;
    continueTurn: boolean;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  finishActiveContext: () => void;
  cancelActiveContext: () => void;
  close: () => void;
}

function createCartesiaLiveBridge(): CartesiaLiveBridge {
  let ws: WebSocket | null = null;
  let connectPromise: Promise<WebSocket | null> | null = null;
  let activeContextId: string | null = null;
  let lastVoiceId = '';
  let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let modelId: 'sonic-3' | 'sonic-2' = 'sonic-3';
  let apiVersion: '2025-04-16' | '2024-11-13' = '2025-04-16';
  let closed = false;
  const contexts = new Map<string, CartesiaContextEntry>();

  const clearIdleCloseTimer = () => {
    if (idleCloseTimer) {
      clearTimeout(idleCloseTimer);
      idleCloseTimer = null;
    }
  };

  const settleWaiter = (entry: CartesiaContextEntry, ok: boolean) => {
    const waiter = entry.waiter;
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    entry.waiter = null;
    waiter.resolve({ ok, bytesSent: entry.bytesSent });
  };

  const settleAllPending = (ok: boolean) => {
    for (const [ctxId, entry] of contexts.entries()) {
      settleWaiter(entry, ok && entry.bytesSent > 0);
      if (!ok) contexts.delete(ctxId);
    }
  };

  const ensureConnected = (): Promise<WebSocket | null> => {
    if (closed) return Promise.resolve(null);
    const rawKey = process.env.CARTESIA_API_KEY;
    if (!rawKey) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve(ws);
    if (connectPromise) return connectPromise;

    const cartesiaKey = stripWrappingQuotes(rawKey);
    const wsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(cartesiaKey)}&cartesia_version=${apiVersion}`;
    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl);
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          connectPromise = null;
          resolve(null);
        }
      }, 4000);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        resolve(socket);
      });

      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            type?: string;
            data?: string;
            done?: boolean;
            error?: string;
            message?: string;
            context_id?: string;
          };
          if (msg.type === 'error') {
            console.warn('Cartesia WS error frame:', msg.message || msg.error || 'unknown error');
          }
          const ctxId = msg.context_id || activeContextId || '';
          const entry = ctxId ? contexts.get(ctxId) : undefined;
          if (!entry) {
            if (msg.type === 'error') {
              const errLower = `${msg.message || ''} ${msg.error || ''}`.toLowerCase();
              if (modelId === 'sonic-3' && /model|sonic-3|unsupported|not found/.test(errLower)) {
                modelId = 'sonic-2';
                apiVersion = '2024-11-13';
              }
              try {
                socket.close();
              } catch {
                // ignore
              }
              settleAllPending(false);
            }
            return;
          }

          if (msg.data) {
            const chunk = Buffer.from(msg.data, 'base64');
            if (chunk.length > 0) {
              entry.bytesSent += chunk.length;
              entry.onChunk(chunk);
              // When streaming clauses continuously (continue: true), resolve as soon as audio starts
              // flowing so the next spoken clause can append seamlessly to the same context_id.
              if (entry.waiter?.continueTurn) {
                settleWaiter(entry, true);
              }
            }
          }

          if (msg.done || msg.type === 'done') {
            settleWaiter(entry, entry.bytesSent > 0);
            entry.onEndTurn?.();
            contexts.delete(ctxId);
            if (activeContextId === ctxId) {
              activeContextId = null;
              clearIdleCloseTimer();
            }
          } else if (msg.type === 'error') {
            const hadAudio = entry.bytesSent > 0;
            const errLower = `${msg.message || ''} ${msg.error || ''}`.toLowerCase();
            if (
              !hadAudio &&
              modelId === 'sonic-3' &&
              /model|sonic-3|unsupported|not found/.test(errLower)
            ) {
              modelId = 'sonic-2';
              apiVersion = '2024-11-13';
              if (ws === socket) {
                ws = null;
              }
              try {
                socket.close();
              } catch {
                // ignore
              }
            }
            settleWaiter(entry, false);
            contexts.delete(ctxId);
            if (activeContextId === ctxId) {
              activeContextId = null;
              clearIdleCloseTimer();
            }
          }
        } catch {
          // ignore malformed Cartesia WS JSON
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (ws === socket) {
          ws = null;
        }
        activeContextId = null;
        clearIdleCloseTimer();
        settleAllPending(false);
      });
    });

    return connectPromise;
  };

  const finishActiveContext = () => {
    clearIdleCloseTimer();
    const ctxId = activeContextId;
    if (!ctxId) return;
    const entry = contexts.get(ctxId);
    const voiceIdToSend = entry?.voiceId || lastVoiceId;
    activeContextId = null;
    if (ws && ws.readyState === WebSocket.OPEN && voiceIdToSend) {
      try {
        ws.send(
          JSON.stringify({
            model_id: modelId,
            transcript: '',
            voice: { mode: 'id', id: voiceIdToSend },
            language: 'en',
            context_id: ctxId,
            output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
            continue: false,
          }),
        );
      } catch {
        // ignore
      }
      if (entry) {
        // Wait for Cartesia 'done' frame naturally; only force-cleanup after 6s if socket stalls
        setTimeout(() => {
          if (contexts.has(ctxId)) {
            settleWaiter(entry, entry.bytesSent > 0);
            entry.onEndTurn?.();
            contexts.delete(ctxId);
          }
        }, 6000);
      }
    } else if (entry) {
      settleWaiter(entry, entry.bytesSent > 0);
      entry.onEndTurn?.();
      contexts.delete(ctxId);
    }
  };

  const cancelActiveContext = () => {
    clearIdleCloseTimer();
    const ctxId = activeContextId;
    activeContextId = null;
    if (ctxId) {
      const entry = contexts.get(ctxId);
      if (entry) {
        settleWaiter(entry, false);
        contexts.delete(ctxId);
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ context_id: ctxId, cancel: true }));
        } catch {
          // ignore
        }
      }
    }
    settleAllPending(false);
  };

  return {
    warmUp: () => {
      void ensureConnected();
    },
    sendClause: async ({ text, voiceId, continueTurn, signal, onChunk, onEndTurn }) => {
      if (closed || signal?.aborted) return { ok: false, bytesSent: 0 };
      const socket = await ensureConnected();
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }

      clearIdleCloseTimer();
      lastVoiceId = voiceId;
      const isContinuation = Boolean(activeContextId && contexts.has(activeContextId));
      const contextId =
        isContinuation && activeContextId
          ? activeContextId
          : crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      if (continueTurn) {
        activeContextId = contextId;
        idleCloseTimer = setTimeout(() => {
          finishActiveContext();
        }, 2400);
      } else {
        activeContextId = null;
      }

      const existing = contexts.get(contextId);
      const entry: CartesiaContextEntry = existing || {
        voiceId,
        onChunk,
        onEndTurn,
        bytesSent: 0,
        waiter: null,
      };
      entry.voiceId = voiceId;
      entry.onChunk = onChunk;
      entry.onEndTurn = onEndTurn;
      const clauseStartBytes = entry.bytesSent;
      contexts.set(contextId, entry);

      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const onAbort = () => {
          cancelActiveContext();
          resolve({ ok: false, bytesSent: entry.bytesSent - clauseStartBytes });
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(
          () => {
            if (entry.waiter && !entry.waiter.settled) {
              const produced = entry.bytesSent > clauseStartBytes;
              settleWaiter(entry, produced);
              if (!continueTurn || !produced) {
                if (produced) entry.onEndTurn?.();
                contexts.delete(contextId);
                if (activeContextId === contextId) activeContextId = null;
              }
            }
          },
          continueTurn ? 2400 : 12_000,
        );

        entry.waiter = {
          continueTurn,
          settled: false,
          timer,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve({ ok: res.ok, bytesSent: Math.max(0, entry.bytesSent - clauseStartBytes) });
          },
        };

        try {
          // Cartesia requires model_id, voice, language, and output_format on every chunk in a continued context
          const payload = {
            model_id: modelId,
            transcript: continueTurn ? `${text.trim()} ` : text.trim(),
            voice: { mode: 'id', id: voiceId },
            language: 'en',
            context_id: contextId,
            output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
            continue: continueTurn,
          };
          socket.send(JSON.stringify(payload));
        } catch {
          signal?.removeEventListener('abort', onAbort);
          settleWaiter(entry, false);
          contexts.delete(contextId);
        }
      });
    },
    finishActiveContext,
    cancelActiveContext,
    close: () => {
      closed = true;
      cancelActiveContext();
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
    },
  };
}

interface ElevenLabsLiveBridge {
  warmUp: (voiceId: string) => void;
  sendClause: (params: {
    text: string;
    voiceId: string;
    continueTurn?: boolean;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  cancelActive: () => void;
  close: () => void;
}

function createElevenLabsLiveBridge(): ElevenLabsLiveBridge {
  let ws: WebSocket | null = null;
  let activeVoiceId = '';
  let connectPromise: Promise<WebSocket | null> | null = null;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let activeTurn: {
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
    bytesSent: number;
    settled: boolean;
    safetyTimer: ReturnType<typeof setTimeout> | null;
    drainTimer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  } | null = null;

  const clearTimers = () => {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  };

  const settleTurn = (ok: boolean, triggerEnd = false) => {
    const turn = activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    if (turn.safetyTimer) clearTimeout(turn.safetyTimer);
    if (turn.drainTimer) clearTimeout(turn.drainTimer);
    turn.safetyTimer = null;
    turn.drainTimer = null;
    activeTurn = null;
    if (triggerEnd) turn.onEndTurn?.();
    turn.resolve({ ok, bytesSent: turn.bytesSent });
  };

  const closeSocketOnly = () => {
    clearTimers();
    connectPromise = null;
    if (ws) {
      const s = ws;
      ws = null;
      try {
        if (s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ text: '' }));
        }
        s.close();
      } catch {
        // ignore
      }
    }
  };

  const ensureConnected = (voiceId: string): Promise<WebSocket | null> => {
    if (closed || !voiceId) return Promise.resolve(null);
    const rawKey = process.env.ELEVENLABS_API_KEY;
    if (!rawKey) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN && activeVoiceId === voiceId) {
      return Promise.resolve(ws);
    }
    if (activeVoiceId && activeVoiceId !== voiceId) {
      settleTurn(false, false);
      closeSocketOnly();
    }
    if (connectPromise && activeVoiceId === voiceId) return connectPromise;

    const elevenKey = stripWrappingQuotes(rawKey);
    activeVoiceId = voiceId;
    const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=eleven_flash_v2_5&output_format=ulaw_8000&inactivity_timeout=180`;

    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl, {
        headers: { 'xi-api-key': elevenKey },
      });
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          if (ws === socket) ws = null;
          connectPromise = null;
          resolve(null);
        }
      }, 4000);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed || activeVoiceId !== voiceId) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        try {
          socket.send(
            JSON.stringify({
              text: ' ',
              voice_settings: { stability: 0.45, similarity_boost: 0.75 },
              generation_config: { chunk_length_schedule: [45, 80, 120, 180] },
            }),
          );
        } catch {
          // ignore
        }
        clearTimers();
        keepAliveTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN && !activeTurn) {
            try {
              socket.send(JSON.stringify({ text: ' ' }));
            } catch {
              // ignore
            }
          }
        }, 15_000);
        resolve(socket);
      });

      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            audio?: string | null;
            isFinal?: boolean;
            error?: string;
          };
          const turn = activeTurn;
          if (!turn || turn.settled) return;
          if (typeof msg.audio === 'string' && msg.audio.length > 0) {
            const chunk = Buffer.from(msg.audio, 'base64');
            if (chunk.length > 0) {
              turn.bytesSent += chunk.length;
              turn.onChunk(chunk);
              if (turn.drainTimer) clearTimeout(turn.drainTimer);
              turn.drainTimer = setTimeout(() => {
                settleTurn(turn.bytesSent > 0, true);
              }, 210);
            }
          }
          if (msg.isFinal) {
            settleTurn(turn.bytesSent > 0, true);
          } else if (msg.error) {
            settleTurn(false, false);
            closeSocketOnly();
          }
        } catch {
          // ignore malformed ElevenLabs frame
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        if (ws === socket) {
          clearTimers();
          ws = null;
          connectPromise = null;
        }
        settleTurn(Boolean(activeTurn && activeTurn.bytesSent > 0), true);
      });
    });

    return connectPromise;
  };

  return {
    warmUp: (voiceId: string) => {
      if (voiceId && !voiceId.startsWith('gemini-')) {
        void ensureConnected(voiceId);
      }
    },
    sendClause: async ({ text, voiceId, signal, onChunk, onEndTurn }) => {
      if (closed || signal?.aborted || !voiceId) return { ok: false, bytesSent: 0 };
      const socket = await ensureConnected(voiceId);
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }
      if (activeTurn) {
        settleTurn(activeTurn.bytesSent > 0, false);
      }
      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const onAbort = () => {
          settleTurn(false, false);
          // Close and immediately re-warm clean socket so buffered tail audio from aborted phrase never bleeds
          closeSocketOnly();
          if (!closed) {
            void ensureConnected(voiceId);
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const safetyTimer = setTimeout(() => {
          const produced = Boolean(activeTurn && activeTurn.bytesSent > 0);
          settleTurn(produced, produced);
        }, 10_000);

        activeTurn = {
          onChunk,
          onEndTurn,
          bytesSent: 0,
          settled: false,
          safetyTimer,
          drainTimer: null,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
        };

        try {
          socket.send(
            JSON.stringify({
              text: `${text.trim()} `,
              flush: true,
            }),
          );
        } catch {
          settleTurn(false, false);
          closeSocketOnly();
        }
      });
    },
    cancelActive: () => {
      if (activeTurn) {
        settleTurn(false, false);
        const vId = activeVoiceId;
        closeSocketOnly();
        if (!closed && vId) {
          void ensureConnected(vId);
        }
      }
    },
    close: () => {
      closed = true;
      settleTurn(false, false);
      closeSocketOnly();
    },
  };
}

interface DeepgramAuraLiveBridge {
  warmUp: (model: string) => void;
  sendClause: (params: {
    text: string;
    model: string;
    signal?: AbortSignal;
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
  }) => Promise<{ ok: boolean; bytesSent: number }>;
  cancelActive: () => void;
  close: () => void;
}

function createDeepgramAuraLiveBridge(): DeepgramAuraLiveBridge {
  interface AuraTurn {
    onChunk: (mulawChunk: Buffer) => void;
    onEndTurn?: () => void;
    bytesSent: number;
    checkedHeader: boolean;
    settled: boolean;
    safetyTimer: ReturnType<typeof setTimeout> | null;
    resolve: (res: { ok: boolean; bytesSent: number }) => void;
  }

  let ws: WebSocket | null = null;
  let activeModel = '';
  let connectPromise: Promise<WebSocket | null> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let clearResetTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let clearingPending = 0;
  const turnQueue: AuraTurn[] = [];

  const clearPingTimer = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const clearBarrierResetTimer = () => {
    if (clearResetTimer) {
      clearTimeout(clearResetTimer);
      clearResetTimer = null;
    }
  };

  const settleTurn = (turn: AuraTurn | undefined, ok: boolean, triggerEnd = false) => {
    if (!turn || turn.settled) return;
    turn.settled = true;
    if (turn.safetyTimer) clearTimeout(turn.safetyTimer);
    turn.safetyTimer = null;
    const idx = turnQueue.indexOf(turn);
    if (idx !== -1) turnQueue.splice(idx, 1);
    if (triggerEnd) turn.onEndTurn?.();
    turn.resolve({ ok, bytesSent: turn.bytesSent });
  };

  const settleAllTurns = (ok: boolean, triggerEnd = false) => {
    while (turnQueue.length > 0) {
      settleTurn(turnQueue[0], ok, triggerEnd);
    }
  };

  const closeSocketOnly = () => {
    clearPingTimer();
    clearBarrierResetTimer();
    connectPromise = null;
    clearingPending = 0;
    if (ws) {
      const s = ws;
      ws = null;
      try {
        if (s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ type: 'Close' }));
        }
        s.close();
      } catch {
        // ignore
      }
    }
  };

  const ensureConnected = (model: string): Promise<WebSocket | null> => {
    const dgKey = getDeepgramApiKey();
    if (closed || !dgKey || !model) return Promise.resolve(null);
    if (ws && ws.readyState === WebSocket.OPEN && activeModel === model) {
      return Promise.resolve(ws);
    }
    if (activeModel && activeModel !== model) {
      settleAllTurns(false, false);
      closeSocketOnly();
    }
    if (connectPromise && activeModel === model) return connectPromise;

    activeModel = model;
    const wsUrl = `wss://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mulaw&sample_rate=8000&container=none`;

    connectPromise = new Promise<WebSocket | null>((resolve) => {
      let opened = false;
      const socket = new WebSocket(wsUrl, {
        headers: { Authorization: `Token ${dgKey}` },
      });
      const handshakeTimer = setTimeout(() => {
        if (!opened) {
          try {
            socket.terminate();
          } catch {
            // ignore
          }
          if (ws === socket) ws = null;
          connectPromise = null;
          resolve(null);
        }
      }, 3500);

      socket.on('open', () => {
        opened = true;
        clearTimeout(handshakeTimer);
        connectPromise = null;
        if (closed || activeModel !== model) {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve(null);
          return;
        }
        ws = socket;
        clearPingTimer();
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              if (turnQueue.length === 0) {
                socket.send(JSON.stringify({ type: 'KeepAlive' }));
              } else {
                socket.ping();
              }
            } catch {
              // ignore
            }
          }
        }, 5500);
        resolve(socket);
      });

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          if (clearingPending > 0) return;
          const turn = turnQueue[0];
          if (!turn || turn.settled) return;
          let chunk: Buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (!turn.checkedHeader) {
            turn.checkedHeader = true;
            if (chunk.length >= 12 && chunk.subarray(0, 4).toString('ascii') === 'RIFF') {
              const dataMarker = chunk.indexOf('data', 12, 'ascii');
              if (dataMarker >= 12 && dataMarker + 8 <= chunk.length) {
                chunk = chunk.subarray(dataMarker + 8);
              } else if (chunk.length > 44) {
                chunk = chunk.subarray(44);
              }
            }
          }
          if (chunk.length > 0) {
            turn.bytesSent += chunk.length;
            turn.onChunk(chunk);
          }
          return;
        }

        try {
          const msg = JSON.parse(data.toString()) as { type?: string; description?: string; err_msg?: string };
          if (msg.type === 'Cleared') {
            clearingPending = Math.max(0, clearingPending - 1);
            if (clearingPending === 0) clearBarrierResetTimer();
            return;
          }
          if (msg.type === 'Flushed') {
            if (clearingPending > 0) return;
            const turn = turnQueue[0];
            if (turn && !turn.settled) {
              settleTurn(turn, turn.bytesSent > 0, true);
            }
          } else if (msg.type === 'Error') {
            console.warn('Deepgram Aura WS error:', msg.description || msg.err_msg || 'unknown');
            settleAllTurns(false, false);
            closeSocketOnly();
          }
        } catch {
          // ignore non-json metadata
        }
      });

      socket.on('error', () => {
        if (!opened) {
          clearTimeout(handshakeTimer);
          connectPromise = null;
          resolve(null);
        }
      });

      socket.on('close', () => {
        clearTimeout(handshakeTimer);
        if (ws === socket) {
          clearPingTimer();
          clearBarrierResetTimer();
          clearingPending = 0;
          ws = null;
          connectPromise = null;
        }
        while (turnQueue.length > 0) {
          const t = turnQueue[0];
          settleTurn(t, t.bytesSent > 0, t.bytesSent > 0);
        }
      });
    });

    return connectPromise;
  };

  return {
    warmUp: (model: string) => {
      if (getDeepgramApiKey() && model) {
        void ensureConnected(model);
      }
    },
    sendClause: async ({ text, model, signal, onChunk, onEndTurn }) => {
      if (closed || signal?.aborted || !model) return { ok: false, bytesSent: 0 };
      let socket = await ensureConnected(model);
      if ((!socket || socket.readyState !== WebSocket.OPEN) && !closed && !signal?.aborted) {
        closeSocketOnly();
        socket = await ensureConnected(model);
      }
      if (!socket || socket.readyState !== WebSocket.OPEN || signal?.aborted) {
        return { ok: false, bytesSent: 0 };
      }

      return new Promise<{ ok: boolean; bytesSent: number }>((resolve) => {
        const turn: AuraTurn = {
          onChunk,
          onEndTurn,
          bytesSent: 0,
          checkedHeader: false,
          settled: false,
          safetyTimer: null,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
        };

        const onAbort = () => {
          clearingPending += 1;
          clearBarrierResetTimer();
          clearResetTimer = setTimeout(() => {
            clearingPending = 0;
          }, 600);
          settleTurn(turn, false, false);
          if (ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'Clear' }));
            } catch {
              // ignore
            }
          }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        turn.safetyTimer = setTimeout(() => {
          settleTurn(turn, turn.bytesSent > 0, turn.bytesSent > 0);
        }, 10_000);

        turnQueue.push(turn);

        try {
          socket.send(JSON.stringify({ type: 'Speak', text: text.trim() }));
          socket.send(JSON.stringify({ type: 'Flush' }));
        } catch {
          settleTurn(turn, false, false);
          closeSocketOnly();
        }
      });
    },
    cancelActive: () => {
      clearingPending += 1;
      clearBarrierResetTimer();
      clearResetTimer = setTimeout(() => {
        clearingPending = 0;
      }, 600);
      settleAllTurns(false, false);
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'Clear' }));
        } catch {
          // ignore
        }
      }
    },
    close: () => {
      closed = true;
      settleAllTurns(false, false);
      closeSocketOnly();
    },
  };
}

async function deliverMulawFallbackIfNeeded(params: {
  callSid: string;
  sentToTwilio: boolean;
  mulawChunks: Buffer[];
  baseUrl?: string;
  metaToken?: string;
  flushTail?: boolean;
}) {
  const { callSid, sentToTwilio, mulawChunks, baseUrl, metaToken, flushTail = true } = params;
  if (sentToTwilio) {
    if (flushTail) {
      flushTwilioStreamTail(callSid);
    }
    return;
  }
  if (!isPstnCallId(callSid) || !baseUrl || mulawChunks.length === 0) return;
  const fullMulaw = applyMulawEdgeFade(Buffer.concat(mulawChunks), {
    fadeInSamples: 80,
    fadeOutSamples: 112,
  });
  if (fullMulaw.length === 0) return;
  const wavBuf = mulawBufferToWav(fullMulaw);
  const clipId = storeClip(wavBuf, 'audio/wav', fullMulaw);
  const audioUrl = buildAudioUrl(baseUrl, clipId, 'audio/wav', metaToken);
  await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
}

async function streamTextToCallAndBrowser(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
  signal?: AbortSignal;
  continueTurn?: boolean;
  cartesiaBridge?: CartesiaLiveBridge | null;
  elevenLabsBridge?: ElevenLabsLiveBridge | null;
  deepgramAuraBridge?: DeepgramAuraLiveBridge | null;
}): Promise<{ provider: string; estimatedCostCents: number; audioDurationMs?: number; aborted?: boolean }> {
  const {
    text,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
    callSid,
    baseUrl,
    browserWs,
    sendPreviewToBrowser,
    signal,
    continueTurn = false,
    cartesiaBridge,
    elevenLabsBridge,
    deepgramAuraBridge,
  } = params;
  const cleanText = text.trim();
  if (!cleanText || signal?.aborted) {
    return { provider: voiceProvider, estimatedCostCents: 0, aborted: Boolean(signal?.aborted) };
  }
  const charCount = cleanText.length;
  const metaToken = signClipMeta({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });
  const canStreamContinuous =
    Boolean(twilioLiveStreams.get(callSid)?.bidirectional) || callSid === 'local';
  const effectiveContinue =
    continueTurn && canStreamContinuous && voiceProvider === 'cartesia' && Boolean(cartesiaBridge);

  // 1. Cartesia Sonic 3 raw 8kHz mu-law persistent WebSocket streaming (~50-90ms first chunk, HTTP fallback)
  if (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY && voiceId) {
    const cartesiaKey = stripWrappingQuotes(process.env.CARTESIA_API_KEY);
    const sonic3Text = formatTtsTextForProvider(cleanText, 'cartesia', 'sonic-3');
    const sonic2Text = formatTtsTextForProvider(cleanText, 'cartesia', 'sonic-2');

    if (cartesiaBridge && canStreamContinuous) {
      let bridgeBytesSent = 0;
      const bridgeRes = await cartesiaBridge.sendClause({
        text: sonic3Text,
        voiceId,
        continueTurn: effectiveContinue,
        signal,
        onChunk: (chunk) => {
          bridgeBytesSent += chunk.length;
          emitMulawChunkToTargets({
            callSid,
            mulawChunk: chunk,
            browserWs,
            sendPreviewToBrowser,
          });
        },
        onEndTurn: () => {
          flushTwilioStreamTail(callSid);
        },
      });
      if (signal?.aborted) {
        return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
      }
      if (bridgeRes.ok) {
        return {
          provider: 'cartesia',
          estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
          audioDurationMs: Math.round(Math.max(bridgeBytesSent, bridgeRes.bytesSent) / 8),
        };
      }
    }

    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let streamedAnyChunk = false;
    let wsBytesSent = 0;

    const tryCartesiaOneShotWs = (modelId: 'sonic-3' | 'sonic-2', apiVersion: string) =>
      new Promise<boolean>((resolve) => {
        let settled = false;
        const contextId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        const wsUrl = `wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(cartesiaKey)}&cartesia_version=${apiVersion}`;
        const ttsWs = new WebSocket(wsUrl);

        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(safetyTimer);
          signal?.removeEventListener('abort', onAbort);
          try {
            if (ttsWs.readyState === WebSocket.OPEN) {
              if (signal?.aborted) {
                ttsWs.send(JSON.stringify({ context_id: contextId, cancel: true }));
              }
              ttsWs.close();
            } else if (ttsWs.readyState === WebSocket.CONNECTING) {
              ttsWs.terminate();
            }
          } catch {
            // ignore
          }
          resolve(ok);
        };

        const onAbort = () => finish(false);
        signal?.addEventListener('abort', onAbort, { once: true });
        const safetyTimer = setTimeout(() => finish(streamedAnyChunk), 12_000);

        ttsWs.on('open', () => {
          if (signal?.aborted) {
            finish(false);
            return;
          }
          ttsWs.send(
            JSON.stringify({
              model_id: modelId,
              transcript: modelId === 'sonic-2' ? sonic2Text : sonic3Text,
              voice: { mode: 'id', id: voiceId },
              language: 'en',
              context_id: contextId,
              output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
              continue: false,
            }),
          );
        });

        ttsWs.on('message', (raw) => {
          if (signal?.aborted) {
            finish(false);
            return;
          }
          try {
            const msg = JSON.parse(raw.toString()) as {
              type?: string;
              data?: string;
              done?: boolean;
              error?: string;
            };
            if (msg.data) {
              const chunk = Buffer.from(msg.data, 'base64');
              if (chunk.length > 0) {
                streamedAnyChunk = true;
                wsBytesSent += chunk.length;
                const streamed = emitMulawChunkToTargets({
                  callSid,
                  mulawChunk: chunk,
                  browserWs,
                  sendPreviewToBrowser,
                });
                if (streamed) sentToTwilio = true;
                else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
              }
            }
            if (msg.done || msg.type === 'done') {
              finish(streamedAnyChunk);
            } else if (msg.type === 'error') {
              finish(false);
            }
          } catch {
            // ignore non-json message
          }
        });

        ttsWs.on('error', () => finish(false));
        ttsWs.on('close', () => finish(streamedAnyChunk));
      });

    let wsCompleted = await tryCartesiaOneShotWs('sonic-3', '2025-04-16');
    if (!wsCompleted && !streamedAnyChunk && !signal?.aborted) {
      wsCompleted = await tryCartesiaOneShotWs('sonic-2', '2024-11-13');
    }

    if (signal?.aborted) {
      return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
    }
    if (wsCompleted) {
      await deliverMulawFallbackIfNeeded({
        callSid,
        sentToTwilio,
        mulawChunks: collectedMulaw,
        baseUrl,
        metaToken,
        flushTail: !effectiveContinue,
      });
      return {
        provider: 'cartesia',
        estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
        audioDurationMs: Math.round(wsBytesSent / 8),
      };
    }

    let resp = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: {
        'X-API-Key': cartesiaKey,
        'Cartesia-Version': '2025-04-16',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: 'sonic-3',
        transcript: sonic3Text,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
      }),
      signal,
    });
    if (!resp.ok && (resp.status === 400 || resp.status === 404 || resp.status === 422)) {
      resp = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: {
          'X-API-Key': cartesiaKey,
          'Cartesia-Version': '2024-11-13',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model_id: 'sonic-2',
          transcript: sonic2Text,
          voice: { mode: 'id', id: voiceId },
          output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
        }),
        signal,
      });
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`Cartesia stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const httpCollectedMulaw: Buffer[] = [];
    let httpSentToTwilio = false;
    let httpBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        httpBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) httpSentToTwilio = true;
        else if (isPstnCallId(callSid)) httpCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'cartesia', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: httpSentToTwilio,
      mulawChunks: httpCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
      audioDurationMs: Math.round(httpBytesSent / 8),
    };
  }

  // 2. ElevenLabs WebSocket streaming 8kHz mu-law (persistent per-call bridge -> one-shot WS -> HTTP fallback)
  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const elevenKey = stripWrappingQuotes(process.env.ELEVENLABS_API_KEY);
    const elevenText = formatTtsTextForProvider(cleanText, 'elevenlabs');
    if (elevenLabsBridge && canStreamContinuous) {
      let bridgeBytesSent = 0;
      const bridgeRes = await elevenLabsBridge.sendClause({
        text: elevenText,
        voiceId,
        continueTurn,
        signal,
        onChunk: (chunk) => {
          bridgeBytesSent += chunk.length;
          emitMulawChunkToTargets({
            callSid,
            mulawChunk: chunk,
            browserWs,
            sendPreviewToBrowser,
          });
        },
        onEndTurn: () => {
          flushTwilioStreamTail(callSid);
        },
      });
      if (signal?.aborted) {
        return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
      }
      if (bridgeRes.ok) {
        return {
          provider: 'elevenlabs',
          estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
          audioDurationMs: Math.round(Math.max(bridgeBytesSent, bridgeRes.bytesSent) / 8),
        };
      }
    }

    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let streamedAnyChunk = false;
    let wsBytesSent = 0;

    const wsCompleted = await new Promise<boolean>((resolve) => {
      let settled = false;
      const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream-input?model_id=eleven_flash_v2_5&output_format=ulaw_8000`;
      const ttsWs = new WebSocket(wsUrl, {
        headers: { 'xi-api-key': elevenKey },
      });

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        signal?.removeEventListener('abort', onAbort);
        try {
          if (ttsWs.readyState === WebSocket.OPEN) {
            ttsWs.close();
          } else if (ttsWs.readyState === WebSocket.CONNECTING) {
            ttsWs.terminate();
          }
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const onAbort = () => finish(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      const safetyTimer = setTimeout(() => finish(streamedAnyChunk), 12_000);

      ttsWs.on('open', () => {
        if (signal?.aborted) {
          finish(false);
          return;
        }
        ttsWs.send(
          JSON.stringify({
            text: ' ',
            voice_settings: { stability: 0.45, similarity_boost: 0.75 },
            generation_config: { chunk_length_schedule: [50, 90, 140, 200] },
          }),
        );
        ttsWs.send(
          JSON.stringify({
            text: `${elevenText} `,
            flush: true,
          }),
        );
        ttsWs.send(JSON.stringify({ text: '' }));
      });

      ttsWs.on('message', (raw) => {
        if (signal?.aborted) {
          finish(false);
          return;
        }
        try {
          const msg = JSON.parse(raw.toString()) as {
            audio?: string | null;
            isFinal?: boolean;
            error?: string;
          };
          if (typeof msg.audio === 'string' && msg.audio.length > 0) {
            const chunk = Buffer.from(msg.audio, 'base64');
            if (chunk.length > 0) {
              streamedAnyChunk = true;
              wsBytesSent += chunk.length;
              const streamed = emitMulawChunkToTargets({
                callSid,
                mulawChunk: chunk,
                browserWs,
                sendPreviewToBrowser,
              });
              if (streamed) sentToTwilio = true;
              else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
            }
          }
          if (msg.isFinal) {
            finish(streamedAnyChunk);
          } else if (msg.error) {
            finish(false);
          }
        } catch {
          // ignore non-json message
        }
      });

      ttsWs.on('error', () => finish(false));
      ttsWs.on('close', () => finish(streamedAnyChunk));
    });

    if (signal?.aborted) {
      return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
    }
    if (wsCompleted) {
      await deliverMulawFallbackIfNeeded({
        callSid,
        sentToTwilio,
        mulawChunks: collectedMulaw,
        baseUrl,
        metaToken,
        flushTail: !effectiveContinue,
      });
      return {
        provider: 'elevenlabs',
        estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
        audioDurationMs: Math.round(wsBytesSent / 8),
      };
    }

    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': elevenKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: elevenText,
          model_id: 'eleven_flash_v2_5',
        }),
        signal,
      },
    );
    if (!resp.ok || !resp.body) {
      throw new Error(`ElevenLabs stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const httpCollectedMulaw: Buffer[] = [];
    let httpSentToTwilio = false;
    let httpBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        httpBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) httpSentToTwilio = true;
        else if (isPstnCallId(callSid)) httpCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'elevenlabs', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: httpSentToTwilio,
      mulawChunks: httpCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'elevenlabs',
      estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
      audioDurationMs: Math.round(httpBytesSent / 8),
    };
  }

  // 3. Fish Audio streaming 8kHz PCM16 -> mu-law
  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const fishText = formatTtsTextForProvider(cleanText, 'fish-audio');
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: fishText,
        reference_id: voiceId,
        format: 'pcm',
        sample_rate: 8000,
        latency: 'balanced',
      }),
      signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Fish Audio stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    let leftover = Buffer.alloc(0);
    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    let fishBytesSent = 0;
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'fish-audio', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (!value || value.byteLength === 0) continue;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, Buffer.from(value)]) : Buffer.from(value);
      const evenLen = combined.length - (combined.length % 2);
      leftover = combined.subarray(evenLen);
      if (evenLen > 0) {
        const sampleCount = evenLen / 2;
        const int16 = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          int16[i] = combined.readInt16LE(i * 2);
        }
        const mulawChunk = pcm16ToMulaw(int16);
        fishBytesSent += mulawChunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) sentToTwilio = true;
        else if (isPstnCallId(callSid)) collectedMulaw.push(mulawChunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'fish-audio', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio,
      mulawChunks: collectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'fish-audio',
      estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)),
      audioDurationMs: Math.round(fishBytesSent / 8),
    };
  }

  // 4. Standard Voice Engine streaming (Gemini TTS with automatic Deepgram Aura-2 spike failover)
  const hasActiveCloneVoice = Boolean(
    voiceId &&
      ((voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY) ||
        (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) ||
        (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY) ||
        (voiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL)),
  );
  const dgKey = getDeepgramApiKey();

  const streamDeepgramAuraTts = async (): Promise<{
    provider: string;
    estimatedCostCents: number;
    audioDurationMs?: number;
    aborted?: boolean;
  }> => {
    const dgText = formatTtsTextForProvider(cleanText, 'deepgram') || cleanText;
    const { primary, fallback } = mapBaseVoiceToDeepgramAura(baseVoiceName);
    if (deepgramAuraBridge && canStreamContinuous) {
      for (const wsModel of [primary, fallback]) {
        let wsBytesSent = 0;
        const wsRes = await deepgramAuraBridge.sendClause({
          text: dgText,
          model: wsModel,
          signal,
          onChunk: (chunk) => {
            wsBytesSent += chunk.length;
            emitMulawChunkToTargets({
              callSid,
              mulawChunk: chunk,
              browserWs,
              sendPreviewToBrowser,
            });
          },
          onEndTurn: () => {
            flushTwilioStreamTail(callSid);
          },
        });
        if (signal?.aborted) {
          return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
        }
        if (wsRes.ok) {
          return {
            provider: 'deepgram-aura',
            estimatedCostCents: Number(((charCount / 1000) * 3.0).toFixed(3)),
            audioDurationMs: Math.round(Math.max(wsBytesSent, wsRes.bytesSent) / 8),
          };
        }
      }
    }
    const models = [primary, fallback, 'aura-asteria-en'];
    let resp: globalThis.Response | null = null;
    let lastStatus = 500;

    for (const model of models) {
      const candidate = await fetch(
        `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=mulaw&sample_rate=8000&container=none`,
        {
          method: 'POST',
          headers: {
            Authorization: `Token ${dgKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: dgText }),
          signal,
        },
      );
      if (candidate.ok && candidate.body) {
        resp = candidate;
        break;
      }
      lastStatus = candidate.status;
      if (candidate.status !== 400 && candidate.status !== 404 && candidate.status !== 422) {
        throw new Error(`Deepgram Aura stream failed (${candidate.status})`);
      }
    }

    if (!resp || !resp.body) {
      throw new Error(`Deepgram Aura stream failed (${lastStatus})`);
    }

    const reader = resp.body.getReader();
    const dgCollectedMulaw: Buffer[] = [];
    let dgSentToTwilio = false;
    let dgBytesSent = 0;
    let checkedFirstChunkHeader = false;

    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
      }
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      if (value && value.byteLength > 0) {
        let chunk: Buffer = Buffer.from(value);
        if (!checkedFirstChunkHeader) {
          checkedFirstChunkHeader = true;
          if (chunk.length >= 12 && chunk.subarray(0, 4).toString('ascii') === 'RIFF') {
            const dataMarker = chunk.indexOf('data', 12, 'ascii');
            if (dataMarker >= 12 && dataMarker + 8 <= chunk.length) {
              chunk = chunk.subarray(dataMarker + 8);
            } else if (chunk.length > 44) {
              chunk = chunk.subarray(44);
            }
          }
        }
        if (chunk.length === 0) continue;
        dgBytesSent += chunk.length;
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) dgSentToTwilio = true;
        else if (isPstnCallId(callSid)) dgCollectedMulaw.push(chunk);
      }
    }
    if (signal?.aborted) {
      return { provider: 'deepgram-aura', estimatedCostCents: 0, aborted: true };
    }
    await deliverMulawFallbackIfNeeded({
      callSid,
      sentToTwilio: dgSentToTwilio,
      mulawChunks: dgCollectedMulaw,
      baseUrl,
      metaToken,
      flushTail: !effectiveContinue,
    });
    return {
      provider: 'deepgram-aura',
      estimatedCostCents: Number(((charCount / 1000) * 3.0).toFixed(3)),
      audioDurationMs: Math.round(dgBytesSent / 8),
    };
  };

  if (!hasActiveCloneVoice) {
    if (dgKey && (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)) {
      return streamDeepgramAuraTts();
    }
    if (process.env.GEMINI_API_KEY) {
      const collectedMulaw: Buffer[] = [];
      let sentToTwilio = false;
      let hadChunks = false;
      let geminiBytesSent = 0;
      try {
        const chosenVoice =
          baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(baseVoiceName)
            ? baseVoiceName
            : 'Charon';
        const hasLaughter = /\[laughter\]/i.test(cleanText);
        const streamModel = hasLaughter ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';
        const streamGeminiText = formatTtsTextForProvider(
          cleanText,
          'gemini-voice-design',
          hasLaughter ? 'gemini-flash' : 'gemini-lite',
        );
        const responseStream = await ttsAi.models.generateContentStream({
          model: streamModel,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: streamGeminiText,
                  speechMetadata: {
                    style: stylePrompt || 'Warm, clear, conversational business owner tone',
                  },
                } as { text: string },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: chosenVoice },
              },
            },
          },
        });
        const pcmState = { leftover: Buffer.alloc(0) };

        for await (const chunk of responseStream) {
          if (signal?.aborted) {
            return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
          }
          const b64 = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (!b64) continue;
          const rawChunk = Buffer.from(b64, 'base64');
          if (rawChunk.length === 0) continue;
          hadChunks = true;
          // Guard in case first chunk carries a 44-byte RIFF header
          const pcmData =
            rawChunk.length > 44 && rawChunk.subarray(0, 4).toString('ascii') === 'RIFF'
              ? rawChunk.subarray(44)
              : rawChunk;
          const mulawChunk = pcm24kChunkToMulaw8k(pcmData, pcmState);
          if (mulawChunk.length > 0) {
            if (signal?.aborted) {
              return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
            }
            geminiBytesSent += mulawChunk.length;
            const streamed = emitMulawChunkToTargets({
              callSid,
              mulawChunk,
              browserWs,
              sendPreviewToBrowser,
            });
            if (streamed) sentToTwilio = true;
            else if (isPstnCallId(callSid)) collectedMulaw.push(mulawChunk);
          }
        }
        if (signal?.aborted) {
          return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
        }
        if (hadChunks) {
          await deliverMulawFallbackIfNeeded({
            callSid,
            sentToTwilio,
            mulawChunks: collectedMulaw,
            baseUrl,
            metaToken,
            flushTail: !effectiveContinue,
          });
          return {
            provider: 'gemini-voice-design',
            estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
            audioDurationMs: Math.round(geminiBytesSent / 8),
          };
        }
      } catch (streamErr) {
        if (signal?.aborted) {
          return { provider: 'gemini-voice-design', estimatedCostCents: 0, aborted: true };
        }
        if (hadChunks) {
          await deliverMulawFallbackIfNeeded({
            callSid,
            sentToTwilio,
            mulawChunks: collectedMulaw,
            baseUrl,
            metaToken,
            flushTail: !effectiveContinue,
          });
          return {
            provider: 'gemini-voice-design',
            estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
            audioDurationMs: Math.round(geminiBytesSent / 8),
          };
        }
        if (isTransientGeminiError(streamErr)) {
          geminiTtsCooldownUntil = Date.now() + 90_000;
          if (dgKey) {
            console.warn('Gemini streaming TTS transient spike; failing over to Deepgram Aura-2.');
            return streamDeepgramAuraTts();
          }
        }
        console.warn('Gemini streaming TTS fallback to unary:', streamErr instanceof Error ? streamErr.message : streamErr);
      }
    }
  }

  if (signal?.aborted) {
    return { provider: voiceProvider, estimatedCostCents: 0, aborted: true };
  }

  // Unary TTS fallback -> 8kHz mu-law (+ TwiML fallback if WS inactive)
  const clip = await synthesizeVoiceClip({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });
  if (signal?.aborted) {
    return { provider: clip.provider, estimatedCostCents: 0, aborted: true };
  }
  const mulawBuf = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
  const streamed = emitMulawChunkToTargets({
    callSid,
    mulawChunk: mulawBuf,
    browserWs,
    sendPreviewToBrowser,
  });
  if (streamed) {
    if (!effectiveContinue) {
      flushTwilioStreamTail(callSid);
    }
  } else if (isPstnCallId(callSid) && baseUrl) {
    const clipId = storeClip(clip.buffer, clip.mimeType, mulawBuf);
    const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);
    await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
  }
  return {
    provider: clip.provider,
    estimatedCostCents: clip.estimatedCostCents,
    audioDurationMs: Math.round(mulawBuf.length / 8),
  };
}

async function streamElevenLabsSpeechToSpeech(params: {
  wavBuffer: Buffer;
  voiceId: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
  signal?: AbortSignal;
}): Promise<{ estimatedCostCents: number; audioDurationMs?: number; aborted?: boolean }> {
  const { wavBuffer, voiceId, callSid, baseUrl, browserWs, sendPreviewToBrowser, signal } = params;
  if (signal?.aborted) return { estimatedCostCents: 0, aborted: true };
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model_id', 'eleven_multilingual_sts_v2');
  form.append('voice_settings', JSON.stringify({ stability: 0.5, similarity_boost: 0.78 }));

  const resp = await fetch(
    `https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': process.env.ELEVENLABS_API_KEY || '',
      },
      body: form,
      signal,
    },
  );
  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`ElevenLabs Speech-to-Speech failed (${resp.status}): ${errText}`);
  }
  const reader = resp.body.getReader();
  const collectedMulaw: Buffer[] = [];
  let sentToTwilio = false;
  let s2sBytesSent = 0;
  while (true) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      return { estimatedCostCents: 0, aborted: true };
    }
    const { done, value } = await reader.read();
    if (done || signal?.aborted) break;
    if (value && value.byteLength > 0) {
      const chunk = Buffer.from(value);
      s2sBytesSent += chunk.length;
      const streamed = emitMulawChunkToTargets({
        callSid,
        mulawChunk: chunk,
        browserWs,
        sendPreviewToBrowser,
      });
      if (streamed) sentToTwilio = true;
      else if (isPstnCallId(callSid)) collectedMulaw.push(chunk);
    }
  }
  if (signal?.aborted) return { estimatedCostCents: 0, aborted: true };
  await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl });
  const approxSec = Math.max(1, wavBuffer.length / 32000);
  return {
    estimatedCostCents: Number((approxSec * 0.35).toFixed(3)),
    audioDurationMs: Math.round(s2sBytesSent / 8),
  };
}

const twilioNotifCache = new Map<string, { summary: string; fetchedAt: number }>();

function parseTwilioApiError(rawText: string): { code?: number; message?: string } {
  try {
    const parsed = JSON.parse(rawText) as { code?: number | string; message?: string };
    const codeNum = parsed.code !== undefined ? Number(parsed.code) : undefined;
    return {
      code: Number.isFinite(codeNum) ? codeNum : undefined,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
    };
  } catch {
    return { message: rawText ? rawText.slice(0, 180) : undefined };
  }
}

async function fetchTwilioCallNotifications(
  laml: LamlCallConfig,
  callSid: string,
  forceFresh = false,
): Promise<string> {
  if (laml.provider === 'signalwire') return '';
  const cached = twilioNotifCache.get(callSid);
  if (!forceFresh && cached && Date.now() - cached.fetchedAt < 3000) {
    return cached.summary;
  }
  try {
    const r = await fetch(
      `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(callSid)}/Notifications.json?PageSize=3`,
      {
        headers: {
          Authorization: laml.authHeader,
        },
      },
    );
    if (!r.ok) return cached?.summary || '';
    const data = (await r.json()) as {
      notifications?: Array<{ error_code?: string; message_text?: string; log?: string }>;
    };
    const errs = (data.notifications || []).filter((n) => n.error_code);
    let summary = '';
    if (errs.length > 0) {
      const first = errs[0];
      let cleanText = first.message_text || '';
      if (cleanText.includes('Msg=')) {
        try {
          const parsed = new URLSearchParams(cleanText);
          cleanText = parsed.get('Msg') || cleanText;
        } catch {
          // keep raw
        }
      }
      summary = `${laml.label} ${first.error_code}${cleanText ? `: ${cleanText.slice(0, 140)}` : ''}`;
    }
    twilioNotifCache.set(callSid, { summary, fetchedAt: Date.now() });
    if (twilioNotifCache.size > 200) {
      const oldestKey = twilioNotifCache.keys().next().value;
      if (oldestKey) twilioNotifCache.delete(oldestKey);
    }
    return summary;
  } catch {
    return cached?.summary || '';
  }
}

async function fetchTwilioCallState(
  laml: LamlCallConfig,
  callSid: string,
  includeNotifications = false,
): Promise<{
  found: boolean;
  mappedStatus: LiveCallRecord['status'];
  rawStatus: string;
  durationSec: number;
  notificationSummary?: string;
}> {
  const r = await fetch(
    `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(callSid)}.json`,
    {
      headers: {
        Authorization: laml.authHeader,
      },
    },
  );
  if (r.status === 404) {
    const notificationSummary = includeNotifications
      ? await fetchTwilioCallNotifications(laml, callSid)
      : '';
    return {
      found: false,
      mappedStatus: 'completed',
      rawStatus: 'not-found',
      durationSec: 0,
      notificationSummary,
    };
  }
  if (!r.ok) {
    const isTransient = r.status === 429 || r.status === 408 || r.status >= 500;
    return {
      found: isTransient,
      mappedStatus: isTransient ? 'active' : 'completed',
      rawStatus: `http-${r.status}`,
      durationSec: 0,
    };
  }
  const data = (await r.json()) as { status?: string; duration?: string };
  const raw = (data.status || '').toLowerCase();
  const mapped: LiveCallRecord['status'] =
    raw === 'in-progress' || raw === 'answered'
      ? 'active'
      : raw === 'completed'
        ? 'completed'
        : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
          ? 'failed'
          : 'ringing';
  const notificationSummary = includeNotifications
    ? await fetchTwilioCallNotifications(laml, callSid)
    : '';
  return {
    found: true,
    mappedStatus: mapped,
    rawStatus: raw,
    durationSec: Number(data.duration || 0) || 0,
    notificationSummary,
  };
}

function notifyEngineNotice(callSid: string, message: string) {
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(JSON.stringify({ type: 'engine_notice', message }));
  }
}

function notifyTwilioLinked(callSid: string) {
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(JSON.stringify({ type: 'twilio_stream_status', connected: true }));
  }
}

function notifyBrowserCallEnded(
  callSid: string,
  status: 'completed' | 'failed',
  rawStatus: string,
  message: string,
  provider: 'twilio' | 'telnyx' | 'signalwire' | 'local-preview' = 'twilio',
) {
  const rec = liveCallStore.get(callSid);
  if (rec) {
    clearPendingRetry(rec);
    rec.status = status;
    rec.updatedAt = Date.now();
  }
  broadcastCallStatus({ providerCallId: callSid, status, rawStatus, provider });
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(
      JSON.stringify({
        type: 'call_ended',
        status,
        rawStatus,
        message,
      }),
    );
  }
}

function schedulePendingDelivery(providerCallId: string, baseUrl: string) {
  if (!providerCallId || !baseUrl) return;
  const laml = getLamlCallConfig(providerCallId);
  if (!laml) return;

  const rec = liveCallStore.get(providerCallId);
  if (!rec || rec.declined || rec.status === 'completed' || rec.status === 'failed') return;
  if (!rec.pendingDtmfDigits && rec.pendingClipIds.length === 0) return;

  rec.retryBaseUrl = baseUrl;
  if (rec.retryTimer) return;
  rec.retryCount = rec.retryCount || 0;

  const tick = async () => {
    const current = liveCallStore.get(providerCallId);
    if (!current) return;
    current.retryTimer = null;
    if (current.declined || current.status === 'completed' || current.status === 'failed') {
      clearPendingRetry(current);
      return;
    }
    const effectiveBaseUrl = current.retryBaseUrl || baseUrl;
    const hasDtmf = Boolean(current.pendingDtmfDigits);
    const hasClip = current.pendingClipIds.length > 0;
    if (!hasDtmf && !hasClip) {
      clearPendingRetry(current);
      return;
    }

    current.retryCount = (current.retryCount || 0) + 1;
    let deliveredSomething = false;
    let lastHttpStatus = 0;
    let lastRetryErrCode: number | undefined;
    let lastRetryErrMsg: string | undefined;

    try {
      if (current.pendingDtmfDigits) {
        const digitsToFlush = current.pendingDtmfDigits;
        const dtmfUrl = `${effectiveBaseUrl}/api/twilio/dtmf?digits=${encodeURIComponent(digitsToFlush)}${laml.provider === 'signalwire' ? '&carrier=signalwire' : ''}`;
        const r = await fetch(
          `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: laml.authHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Url: dtmfUrl, Method: 'POST' }),
          },
        );
        lastHttpStatus = r.status;
        if (r.ok) {
          if (current.pendingDtmfDigits === digitsToFlush) {
            current.pendingDtmfDigits = '';
          } else if (current.pendingDtmfDigits.startsWith(digitsToFlush)) {
            current.pendingDtmfDigits = current.pendingDtmfDigits.slice(digitsToFlush.length);
          }
          current.notFoundRetryCount = 0;
          current.twimlStarted = true;
          current.updatedAt = Date.now();
          deliveredSomething = true;
          const bs = browserLiveSessions.get(providerCallId);
          if (bs && !bs.closed && bs.ws.readyState === bs.ws.OPEN) {
            bs.ws.send(JSON.stringify({ type: 'dtmf_sent', digits: digitsToFlush, queued: false }));
          }
          notifyTwilioLinked(providerCallId);
          notifyEngineNotice(providerCallId, '');
        } else {
          const retryErr = parseTwilioApiError(await r.text().catch(() => ''));
          lastRetryErrCode = retryErr.code;
          lastRetryErrMsg = retryErr.message;
        }
      } else if (current.pendingClipIds.length > 0) {
        const activeStream = twilioLiveStreams.get(providerCallId);
        if (
          activeStream &&
          activeStream.bidirectional &&
          activeStream.streamSid &&
          activeStream.ws.readyState === activeStream.ws.OPEN
        ) {
          while (current.pendingClipIds.length > 0) {
            const next = shiftPendingClip(current);
            if (!next) break;
            const clip = clipStore.get(next.clipId);
            if (clip) {
              const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
              activeStream.pacer.enqueue(mulaw);
              activeStream.pacer.flushTail();
            }
          }
          current.notFoundRetryCount = 0;
          current.twimlStarted = true;
          current.updatedAt = Date.now();
          deliveredSomething = true;
          notifyTwilioLinked(providerCallId);
          notifyEngineNotice(providerCallId, '');
        } else {
          const batchRefs: PendingClipRef[] = [];
          for (const id of current.pendingClipIds.slice(0, 5)) {
            batchRefs.push({
              clipId: id,
              metaToken: current.pendingClipTokens?.[id],
            });
          }
          const firstRef = batchRefs[0];
          const extraParam = batchRefs
            .slice(1)
            .map((ref) => `${ref.clipId}:${ref.metaToken || ''}`)
            .join(',');
          const twimlParams = new URLSearchParams();
          if (firstRef.metaToken) twimlParams.set('t', firstRef.metaToken);
          if (extraParam) twimlParams.set('q', extraParam);
          if (laml.provider === 'signalwire') twimlParams.set('carrier', 'signalwire');
          const twimlQs = twimlParams.toString();
          const twimlUrl = `${effectiveBaseUrl}/api/twilio/twiml/${firstRef.clipId}${twimlQs ? `?${twimlQs}` : ''}`;
          const r = await fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Url: twimlUrl, Method: 'POST' }),
            },
          );
          lastHttpStatus = r.status;
          if (r.ok) {
            for (const delivered of batchRefs) {
              const idx = current.pendingClipIds.indexOf(delivered.clipId);
              if (idx >= 0) {
                current.pendingClipIds.splice(idx, 1);
              }
              if (current.pendingClipTokens) {
                delete current.pendingClipTokens[delivered.clipId];
              }
            }
            current.notFoundRetryCount = 0;
            current.twimlStarted = true;
            current.updatedAt = Date.now();
            deliveredSomething = true;
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
          } else {
            const retryErr = parseTwilioApiError(await r.text().catch(() => ''));
            lastRetryErrCode = retryErr.code;
            lastRetryErrMsg = retryErr.message;
            const streamNow = twilioLiveStreams.get(providerCallId);
            if (
              streamNow &&
              streamNow.bidirectional &&
              streamNow.streamSid &&
              streamNow.ws.readyState === streamNow.ws.OPEN
            ) {
              while (current.pendingClipIds.length > 0) {
                const next = shiftPendingClip(current);
                if (!next) break;
                const clip = clipStore.get(next.clipId);
                if (clip) {
                  const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                  streamNow.pacer.enqueue(mulaw);
                  streamNow.pacer.flushTail();
                }
              }
              current.notFoundRetryCount = 0;
              deliveredSomething = true;
              notifyTwilioLinked(providerCallId);
              notifyEngineNotice(providerCallId, '');
            }
          }
        }
      }

      if (!deliveredSomething) {
        const state = await fetchTwilioCallState(laml, providerCallId, false).catch(() => null);
        if (state && (!state.found || state.mappedStatus === 'completed' || state.mappedStatus === 'failed')) {
          const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
          const msg =
            !state.found || state.rawStatus === 'not-found'
              ? `The phone call has already ended on ${laml.label}.`
              : `Call ended on ${laml.label} (${state.rawStatus}${state.durationSec ? ` after ${state.durationSec}s` : ''}).`;
          notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, msg, laml.provider);
          return;
        }
        const isNotFound = lastHttpStatus === 404 || lastRetryErrCode === 20404;
        if (isNotFound) {
          current.notFoundRetryCount = (current.notFoundRetryCount || 0) + 1;
          if (current.notFoundRetryCount >= 4) {
            clearPendingRetry(current);
            notifyEngineNotice(
              providerCallId,
              `Waiting for ${laml.label} audio stream — press any key on the phone handset if prompted.`,
            );
            return;
          }
          notifyEngineNotice(
            providerCallId,
            `Waiting for ${laml.label} audio link — press any key on the phone handset if prompted.`,
          );
        } else if (lastRetryErrCode && lastRetryErrCode !== 21220) {
          notifyEngineNotice(
            providerCallId,
            `${laml.label} ${lastRetryErrCode}${lastRetryErrMsg ? `: ${lastRetryErrMsg}` : ''} — retrying.`,
          );
        }
      }
    } catch {
      // retry on next tick if attempts remain
    }

    const latest = liveCallStore.get(providerCallId);
    if (!latest) return;
    const stillHasWork = Boolean(latest.pendingDtmfDigits || latest.pendingClipIds.length > 0);
    if (
      stillHasWork &&
      (latest.retryCount || 0) < 90 &&
      !latest.declined &&
      latest.status !== 'completed' &&
      latest.status !== 'failed'
    ) {
      latest.retryTimer = setTimeout(() => {
        void tick();
      }, deliveredSomething ? 4500 : 2000);
    } else {
      clearPendingRetry(latest);
    }
  };

  rec.retryTimer = setTimeout(() => {
    void tick();
  }, 2000);
}

async function pushAudioToLiveCall(params: {
  providerCallId: string;
  clipId: string;
  audioUrl: string;
  baseUrl: string;
  metaToken?: string;
}): Promise<void> {
  const { providerCallId, clipId, audioUrl, baseUrl, metaToken } = params;
  if (!providerCallId || providerCallId === 'local') return;

  // Prefer active bidirectional Media Stream when connected (no <Play> interruption!)
  const sendViaActiveStream = (stream: TwilioLiveStream | undefined): boolean => {
    if (
      stream &&
      stream.bidirectional &&
      stream.streamSid &&
      stream.ws.readyState === stream.ws.OPEN
    ) {
      const clip = clipStore.get(clipId);
      if (clip) {
        const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
        stream.pacer.enqueue(mulaw);
        stream.pacer.flushTail();
        markOutboundEchoGuard(providerCallId, 220);
        return true;
      }
    }
    return false;
  };

  if (sendViaActiveStream(twilioLiveStreams.get(providerCallId))) {
    return;
  }

  const liveRec = liveCallStore.get(providerCallId);
  const laml = getLamlCallConfig(providerCallId);

  // If <Connect><Stream> TwiML has started and WS is mid-handshake, wait briefly before firing a destructive redirect
  if (laml && liveRec?.twimlStarted) {
    for (const waitMs of [150, 200, 250]) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (sendViaActiveStream(twilioLiveStreams.get(providerCallId))) {
        return;
      }
    }
  }

  if (laml) {
    if (liveRec) {
      if (liveRec.status === 'completed' || liveRec.status === 'failed') {
        throw new Error(`Call already ended (${liveRec.status}).`);
      }
      liveRec.updatedAt = Date.now();
    } else {
      pruneLiveCalls();
      liveCallStore.set(providerCallId, {
        status: 'active',
        provider: laml.provider,
        direction: 'outbound',
        fromPhone: laml.fromNumber,
        toPhone: '',
        pendingClipIds: [],
        updatedAt: Date.now(),
      });
    }
    const targetParams = new URLSearchParams();
    if (metaToken) targetParams.set('t', metaToken);
    if (laml.provider === 'signalwire') targetParams.set('carrier', 'signalwire');
    const targetQs = targetParams.toString();
    const twimlTargetUrl = `${baseUrl}/api/twilio/twiml/${clipId}${targetQs ? `?${targetQs}` : ''}`;

    const sendLamlUpdate = () =>
      fetch(
        `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: laml.authHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            Url: twimlTargetUrl,
            Method: 'POST',
          }),
        },
      );

    let lamlResp = await sendLamlUpdate();
    if (!lamlResp.ok) {
      const errText = await lamlResp.text();
      const parsedErr = parseTwilioApiError(errText);
      if (lamlResp.status === 404 || lamlResp.status === 400) {
        let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
          found: false,
          mappedStatus: 'completed' as const,
          rawStatus: 'not-found',
          durationSec: 0,
          notificationSummary: '',
        }));
        if (state.found && state.mappedStatus === 'ringing') {
          const rec = liveCallStore.get(providerCallId);
          if (rec) {
            queuePendingClip(rec, clipId, metaToken);
            schedulePendingDelivery(providerCallId, baseUrl);
          }
          return;
        }
        let latestParsedErr = parsedErr;
        for (const delayMs of [600, 1200]) {
          if (!state.found || state.mappedStatus !== 'active') break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          lamlResp = await sendLamlUpdate();
          if (lamlResp.ok) {
            const rec = liveCallStore.get(providerCallId);
            if (rec) {
              rec.twimlStarted = true;
              rec.updatedAt = Date.now();
            }
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return;
          }
          latestParsedErr = parseTwilioApiError(await lamlResp.text().catch(() => ''));
          state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
        }
        if (state.found && state.mappedStatus === 'active') {
          const streamNow = twilioLiveStreams.get(providerCallId);
          if (
            streamNow &&
            streamNow.bidirectional &&
            streamNow.streamSid &&
            streamNow.ws.readyState === streamNow.ws.OPEN
          ) {
            const clip = clipStore.get(clipId);
            if (clip) {
              const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
              streamNow.pacer.enqueue(mulaw);
              streamNow.pacer.flushTail();
            }
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return;
          }
          const rec = liveCallStore.get(providerCallId);
          if (rec) {
            queuePendingClip(rec, clipId, metaToken);
            schedulePendingDelivery(providerCallId, baseUrl);
          }
          const isNotFound = latestParsedErr.code === 20404;
          const hasSpecificError = Boolean(
            latestParsedErr.code && latestParsedErr.code !== 21220 && !isNotFound,
          );
          notifyEngineNotice(
            providerCallId,
            state.notificationSummary
              ? `${laml.label} notice (${state.notificationSummary}) — speech queued and retrying.`
              : hasSpecificError
                ? `${laml.label} ${latestParsedErr.code}${latestParsedErr.message ? `: ${latestParsedErr.message}` : ''} — speech queued and retrying.`
                : `Speech queued — waiting a moment for ${laml.label} voice stream to link.`,
          );
          return;
        }
        const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
        const baseMsg =
          !state.found || state.rawStatus === 'not-found'
            ? `The phone call has already ended on ${laml.label}.`
            : `Call ended on ${laml.label} (${state.rawStatus}${state.durationSec ? ` after ${state.durationSec}s` : ''}).`;
        const friendlyMsg = state.notificationSummary
          ? `${baseMsg} (${state.notificationSummary})`
          : baseMsg;
        notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, friendlyMsg, laml.provider);
        throw new Error(friendlyMsg);
      }
      throw new Error(`${laml.label} live playback failed (${lamlResp.status}): ${errText}`);
    }
    const recOk = liveCallStore.get(providerCallId);
    if (recOk) {
      recOk.twimlStarted = true;
      recOk.updatedAt = Date.now();
    }
    notifyTwilioLinked(providerCallId);
    notifyEngineNotice(providerCallId, '');
    return;
  }

  if ((liveRec?.provider === 'telnyx' || (!liveRec && !laml)) && process.env.TELNYX_API_KEY) {
    const playResp = await fetch(
      `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ audio_url: audioUrl, stop: 'current' }),
      },
    );
    if (!playResp.ok) {
      const errText = await playResp.text();
      if (playResp.status === 404 || playResp.status === 422) {
        notifyBrowserCallEnded(
          providerCallId,
          'completed',
          'carrier-ended',
          'The phone call has already ended on Telnyx.',
          'telnyx',
        );
      }
      throw new Error(`Telnyx live playback failed: ${errText}`);
    }
  }
}

function sanitizeDtmfDigits(raw: string): string {
  return raw.replace(/[^0-9A-Da-d*#wW]/g, '').slice(0, 32);
}

async function sendDtmfToLiveCall(params: {
  providerCallId: string;
  digits: string;
  baseUrl: string;
}): Promise<{ digits: string; queued?: boolean; notice?: string }> {
  const { providerCallId, digits, baseUrl } = params;
  const cleanDigits = sanitizeDtmfDigits(digits);
  if (!cleanDigits) {
    return { digits: '', queued: false, notice: 'Tap 0-9, *, or # on the keypad.' };
  }
  if (!providerCallId || providerCallId === 'local') {
    return { digits: cleanDigits };
  }

  const liveRec = liveCallStore.get(providerCallId);
  const laml = getLamlCallConfig(providerCallId);

  if (laml) {
    const dtmfUrl = `${baseUrl}/api/twilio/dtmf?digits=${encodeURIComponent(cleanDigits)}${laml.provider === 'signalwire' ? '&carrier=signalwire' : ''}`;

    const sendDtmfUpdate = () =>
      fetch(
        `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: laml.authHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            Url: dtmfUrl,
            Method: 'POST',
          }),
        },
      );

    let resp = await sendDtmfUpdate();
    if (!resp.ok) {
      const errText = await resp.text();
      if (resp.status === 404 || resp.status === 400) {
        let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
          found: false,
          mappedStatus: 'completed' as const,
          rawStatus: 'not-found',
          durationSec: 0,
          notificationSummary: '',
        }));
        if (state.found && state.mappedStatus === 'active') {
          await new Promise((resolve) => setTimeout(resolve, 350));
          resp = await sendDtmfUpdate();
          if (resp.ok) {
            notifyTwilioLinked(providerCallId);
            notifyEngineNotice(providerCallId, '');
            return { digits: cleanDigits };
          }
          state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
        }
        if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
          let rec = liveCallStore.get(providerCallId);
          if (!rec) {
            pruneLiveCalls();
            rec = {
              status: state.mappedStatus,
              provider: laml.provider,
              direction: 'outbound',
              fromPhone: laml.fromNumber,
              toPhone: '',
              pendingClipIds: [],
              updatedAt: Date.now(),
            };
            liveCallStore.set(providerCallId, rec);
          }
          queuePendingDtmf(rec, cleanDigits);
          schedulePendingDelivery(providerCallId, baseUrl);
          return {
            digits: cleanDigits,
            queued: true,
            notice: state.notificationSummary
              ? `${laml.label} notice (${state.notificationSummary}) — keypad press queued and retrying.`
              : `Keypad press queued — waiting for ${laml.label} voice stream to link.`,
          };
        }
        const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
        const msg =
          !state.found || state.rawStatus === 'not-found'
            ? `The phone call has already ended on ${laml.label}.`
            : `Call ended on ${laml.label} (${state.rawStatus}).`;
        notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, msg, laml.provider);
        throw new Error(msg);
      }
      throw new Error(`Could not send keypad tone (${resp.status}): ${errText}`);
    }
    notifyTwilioLinked(providerCallId);
    notifyEngineNotice(providerCallId, '');
    return { digits: cleanDigits };
  }

  if ((liveRec?.provider === 'telnyx' || (!liveRec && !laml)) && process.env.TELNYX_API_KEY) {
    const resp = await fetch(
      `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/send_dtmf`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ digits: cleanDigits }),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Telnyx keypad error: ${errText}`);
    }
    return { digits: cleanDigits };
  }

  return { digits: cleanDigits };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const captureRawBody = (req: Request, _res: Response, buf: Buffer) => {
    (req as AuthedWorkspaceRequest).rawBody = buf.toString('utf8');
  };
  app.use(express.json({ limit: '14mb', verify: captureRawBody }));
  app.use(express.urlencoded({ extended: false, verify: captureRawBody }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/status', async (_req, res) => {
    const migrations = await checkSupabaseMigrations();
    res.json({
      supabaseConfigured: migrations.supabaseConfigured,
      migrations,
    });
  });

  app.get('/api/auth/session', requireAuth, async (req: AuthedRequest, res) => {
    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        user: req.user,
        migrations,
        needsMigrations: true,
      });
      return;
    }

    try {
      const admin = getSupabaseAdmin();
      const { data: membershipRows, error: memErr } = await admin
        .from('workspace_members')
        .select('*')
        .eq('user_id', req.user!.uid)
        .limit(1);

      if (memErr) {
        res.status(500).json({ error: memErr.message, migrations });
        return;
      }

      const membership = membershipRows?.[0] || null;
      let workspace = null;
      if (membership?.workspace_id) {
        const { data: wsRows } = await admin
          .from('workspaces')
          .select('*')
          .eq('id', membership.workspace_id)
          .limit(1);
        workspace = wsRows?.[0] || null;
      }

      res.json({
        user: req.user,
        membership,
        workspace,
        needsOnboarding: !membership,
        migrations,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load Supabase session state.',
        migrations,
      });
    }
  });

  app.post('/api/auth/create-workspace', requireAuth, async (req: AuthedRequest, res) => {
    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        migrations,
      });
      return;
    }

    try {
      const rawName = (req.body as { name?: unknown; workspaceName?: unknown })?.name ??
        (req.body as { workspaceName?: unknown })?.workspaceName;
      const workspaceName =
        typeof rawName === 'string' && rawName.trim()
          ? rawName.trim().slice(0, 100)
          : `${req.user!.displayName.split(' ')[0] || 'My'} Workspace`;

      const userClient = getSupabaseUserClient(req.accessToken!);
      const { data, error } = await userClient.rpc('create_workspace', {
        workspace_name: workspaceName,
      });

      if (error) {
        res.status(400).json({ error: error.message });
        return;
      }

      res.json({ ok: true, workspace: data });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to create workspace.',
      });
    }
  });

  app.post('/api/auth/accept-invite', requireAuth, async (req: AuthedRequest, res) => {
    const migrations = await checkSupabaseMigrations();
    if (!migrations.schemaReady) {
      res.status(503).json({
        error: migrations.message,
        migrations,
      });
      return;
    }

    try {
      const body = req.body as { token?: unknown; inviteToken?: unknown; inviteId?: unknown };
      const rawToken = body?.token ?? body?.inviteToken ?? body?.inviteId;
      const inviteToken = typeof rawToken === 'string' ? rawToken.trim() : '';
      if (!inviteToken) {
        res.status(400).json({ error: 'Invite token is required.' });
        return;
      }

      const userClient = getSupabaseUserClient(req.accessToken!);
      const { data, error } = await userClient.rpc('accept_invite', {
        invite_token: inviteToken,
      });

      if (error) {
        res.status(400).json({ error: error.message });
        return;
      }

      res.json({ ok: true, result: data });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to accept invite.',
      });
    }
  });

  registerSupabaseDataRoutes(app, requireAuth, { transcribeAudioWithFallback });

  async function buildConfigStatusPayload(
    req: Request,
    requestedProvider?: TelephonyCarrier | null,
  ) {
    const baseUrl = getBaseUrl(req);
    await resolveTelnyxConnectionId(baseUrl);
    const status = getProviderStatus(baseUrl, requestedProvider);
    const probe = await probePublicWebhookUrl(baseUrl);
    const requestHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    let webhookHost = '';
    try {
      webhookHost = new URL(baseUrl).host.toLowerCase();
    } catch {
      // ignore
    }
    const splitHost = Boolean(
      probe.reachable && requestHost && webhookHost && requestHost !== webhookHost,
    );
    return {
      ...status,
      publicWebhookReachable: probe.reachable,
      publicWebhookMessage: probe.message,
      publicWebhookSplitHost: splitHost,
      publicWebhookSplitMessage: splitHost
        ? `You're viewing ${requestHost}, while call server webhooks route to ${baseUrl}. Open ${baseUrl} directly so live audio and server link status stay synced.`
        : '',
    };
  }

  app.get('/api/config/status', requireAuth, async (req, res) => {
    const requested = normalizeTelephonyProviderChoice(req.query.telephonyProvider);
    res.json(await buildConfigStatusPayload(req, requested));
  });

  app.post(
    '/api/config/telephony-provider',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      const provider = normalizeTelephonyProviderChoice((req.body as { provider?: unknown })?.provider);
      if (!provider) {
        res.status(400).json({ error: 'Invalid Call Server selection.' });
        return;
      }
      selectedTelephonyOverride = provider;
      if (req.workspace?.id && isSupabaseServerConfigured()) {
        await getSupabaseAdmin()
          .from('workspaces')
          .update({ telephony_provider: provider, updated_at: new Date().toISOString() })
          .eq('id', req.workspace.id);
      }
      res.json(await buildConfigStatusPayload(req, provider));
    },
  );

  app.post(
    '/api/config/telnyx/auto-setup',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req, res) => {
    const apiKey = (process.env.TELNYX_API_KEY || '').trim();
    const fromNumber = (process.env.TELNYX_FROM_NUMBER || '').trim();
    if (!apiKey || !fromNumber) {
      const missing: string[] = [];
      if (!apiKey) missing.push('TELNYX_API_KEY');
      if (!fromNumber) missing.push('TELNYX_FROM_NUMBER');
      res.status(422).json({
        error: `Add ${missing.join(' and ')} in Settings > Secrets first.`,
      });
      return;
    }

    const baseUrl = getBaseUrl(req);
    const resolved = await resolveTelnyxConnectionId(baseUrl, true);
    let finalConnectionId = resolved.connectionId;
    let finalAppName = resolved.appName;

    if (!finalConnectionId) {
      if (!baseUrl.startsWith('https://') || baseUrl.includes('localhost') || baseUrl.includes('127.')) {
        res.status(422).json({
          error:
            'Call Server 1 requires a public HTTPS webhook URL to register a voice application. Publish the app or set PUBLIC_BASE_URL first.',
        });
        return;
      }
      const createResp = await fetch('https://api.telnyx.com/v2/call_control_applications', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          application_name: 'RelayTone Voice',
          webhook_event_url: `${baseUrl}/api/webhooks/telnyx/call`,
          webhook_api_version: '2',
          active: true,
        }),
      });
      if (!createResp.ok) {
        const errText = await createResp.text();
        res.status(422).json({ error: `Could not create Call Server 1 Voice App: ${errText}` });
        return;
      }
      const created = (await createResp.json()) as {
        data?: { id?: string; application_name?: string };
      };
      finalConnectionId = created.data?.id || '';
      finalAppName = created.data?.application_name || 'RelayTone Voice';
      if (!finalConnectionId) {
        res.status(502).json({ error: 'Call Server 1 created the Voice App but did not return an ID.' });
        return;
      }
    }

    let numberLinked = Boolean(
      resolved.phoneNumberAssignedConnectionId &&
        resolved.phoneNumberAssignedConnectionId === finalConnectionId,
    );
    if (resolved.phoneNumberId && !numberLinked) {
      const linkResp = await fetch(
        `https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(resolved.phoneNumberId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ connection_id: finalConnectionId }),
        },
      );
      if (linkResp.ok) {
        numberLinked = true;
      }
    }

    cachedTelnyxConnection = {
      connectionId: finalConnectionId,
      source: 'auto',
      appName: finalAppName,
      outboundProfileId: resolved.outboundProfileId || '',
      phoneNumberId: resolved.phoneNumberId,
      phoneNumberAssignedConnectionId: numberLinked
        ? finalConnectionId
        : resolved.phoneNumberAssignedConnectionId,
      callControlAppCount: Math.max(1, resolved.callControlAppCount),
      errorMessage: '',
      checkedAt: Date.now(),
    };

    let assignedOutboundProfileId = resolved.outboundProfileId || '';
    if (!assignedOutboundProfileId) {
      const profileAttach = await assignTelnyxOutboundVoiceProfile(
        apiKey,
        finalConnectionId,
        undefined,
        baseUrl,
      );
      if (profileAttach.ok) {
        assignedOutboundProfileId = profileAttach.profileId;
      }
    }

    selectedTelephonyOverride = 'telnyx';

    res.json({
      ok: true,
      connectionId: finalConnectionId,
      appName: finalAppName,
      outboundProfileId: assignedOutboundProfileId,
      numberLinked,
      ...(await buildConfigStatusPayload(req, 'telnyx')),
    });
  });

  app.post(
    '/api/config/telnyx/outbound-profile',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req, res) => {
    const apiKey = (process.env.TELNYX_API_KEY || '').trim();
    if (!apiKey) {
      res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
      return;
    }
    const baseUrl = getBaseUrl(req);
    const resolved = await resolveTelnyxConnectionId(baseUrl, true);
    const connectionId = resolved.connectionId;
    if (!connectionId) {
      res.status(422).json({
        error: 'No Call Server 1 Voice App ID found yet. Link the Voice App first.',
      });
      return;
    }
    const rawProfileId =
      typeof (req.body as { profileId?: unknown })?.profileId === 'string'
        ? ((req.body as { profileId?: string }).profileId || '').trim()
        : '';
    if (rawProfileId && !/^[A-Za-z0-9_-]{3,80}$/.test(rawProfileId)) {
      res.status(400).json({ error: 'Enter a valid numeric or UUID Outbound Profile ID.' });
      return;
    }
    const attach = await assignTelnyxOutboundVoiceProfile(
      apiKey,
      connectionId,
      rawProfileId || undefined,
      baseUrl,
    );
    if (!attach.ok) {
      res.status(422).json({ error: attach.error || 'Could not attach Outbound Voice Profile.' });
      return;
    }
    res.json({
      ok: true,
      outboundProfileId: attach.profileId,
      ...(await buildConfigStatusPayload(req, 'telnyx')),
    });
  });

  app.post('/api/config/signalwire/verify', requireAuth, async (_req, res) => {
    const sw = getSignalWireConfig();
    if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
      res.status(422).json({
        ok: false,
        error: `Call Server 3 is missing required credentials (${sw.missing.join(', ')}).`,
      });
      return;
    }
    if (sw.invalidSpaceHost || sw.isPersonalAccessToken || sw.invalidProjectIdFormat) {
      const diag = await diagnoseSignalWireAuthError(sw, 'Unauthorized', 'voice');
      res.status(422).json({ ok: false, error: diag });
      return;
    }
    const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
    try {
      const acctResp = await fetch(
        `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
        {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!acctResp.ok) {
        const rawErr = await acctResp.text();
        const diag =
          acctResp.status === 401 || acctResp.status === 403 || /unauthorized/i.test(rawErr)
            ? await diagnoseSignalWireAuthError(sw, rawErr, 'voice')
            : `Call Server 3 error (${acctResp.status}): ${rawErr}`;
        res.status(422).json({ ok: false, error: diag });
        return;
      }
      const acctJson = (await acctResp.json().catch(() => ({}))) as {
        friendly_name?: string;
        status?: string;
      };
      const callsResp = await fetch(
        `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Calls.json?PageSize=1`,
        {
          headers: { Authorization: authHeader },
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!callsResp.ok) {
        const rawErr = await callsResp.text();
        const diag =
          callsResp.status === 401 || callsResp.status === 403 || /unauthorized/i.test(rawErr)
            ? await diagnoseSignalWireAuthError(sw, rawErr, 'voice')
            : `Call Server 3 calling check error (${callsResp.status}): ${rawErr}`;
        res.status(422).json({ ok: false, error: diag });
        return;
      }
      res.json({
        ok: true,
        spaceHost: sw.spaceHost,
        friendlyName: acctJson.friendly_name || sw.spaceHost,
        status: acctJson.status || 'active',
        message: `Connected to Call Server 3 (${acctJson.friendly_name || sw.spaceHost}) with calling access verified.`,
      });
    } catch (err) {
      res.status(422).json({
        ok: false,
        error: `Could not reach Call Server 3 (${sw.spaceHost}): ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  });

  app.post('/api/config/rvc/verify', requireAuth, async (_req, res) => {
    const rvc = getRvcConfig();
    if (!rvc.configured) {
      res.status(422).json({
        ok: false,
        error: rvc.error || 'RVC_WS_URL is not configured in Secrets.',
      });
      return;
    }

    const result = await new Promise<{ ok: boolean; message?: string; error?: string }>((resolve) => {
      let settled = false;
      const done = (payload: { ok: boolean; message?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          probeWs.close();
        } catch {
          // ignore
        }
        resolve(payload);
      };

      const probeWs = new WebSocket(
        rvc.wsUrl,
        rvc.apiKey ? { headers: { Authorization: `Bearer ${rvc.apiKey}` } } : undefined,
      );

      const timeout = setTimeout(() => {
        done({
          ok: false,
          error: `Timed out connecting to RVC WebSocket at ${rvc.wsUrl}. Make sure your GPU pod/service is running.`,
        });
      }, 5000);

      probeWs.on('open', () => {
        try {
          probeWs.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // ignore
        }
        setTimeout(() => {
          done({
            ok: true,
            message: `Connected to RVC WebSocket worker (${new URL(rvc.wsUrl).host}).`,
          });
        }, 250);
      });

      probeWs.on('message', (data) => {
        try {
          const parsed = JSON.parse(data.toString()) as { type?: string; model?: string; message?: string };
          if (parsed.type === 'pong' || parsed.type === 'ready') {
            done({
              ok: true,
              message: `Connected to RVC worker (${parsed.model || new URL(rvc.wsUrl).host}).`,
            });
          } else if (parsed.type === 'error') {
            done({
              ok: false,
              error: parsed.message || 'RVC worker rejected the test handshake.',
            });
          }
        } catch {
          // ignore binary/non-json frames during handshake
        }
      });

      probeWs.on('error', (err) => {
        done({
          ok: false,
          error: `Could not connect to RVC WebSocket: ${err.message}`,
        });
      });

      probeWs.on('close', (code, reason) => {
        if (!settled) {
          done({
            ok: false,
            error: `RVC WebSocket closed during test (code ${code}${reason ? `: ${reason.toString()}` : ''}).`,
          });
        }
      });
    });

    if (!result.ok) {
      res.status(422).json(result);
      return;
    }
    res.json(result);
  });

  app.post('/api/config/deepgram/verify', requireAuth, async (_req, res) => {
    const dgKey = getDeepgramApiKey();
    if (!dgKey) {
      res.status(422).json({
        ok: false,
        error: 'DEEPGRAM_API_KEY is not set in Settings → Secrets.',
      });
      return;
    }
    try {
      const resp = await fetch('https://api.deepgram.com/v1/projects', {
        headers: { Authorization: `Token ${dgKey}` },
        signal: AbortSignal.timeout(6000),
      });
      if (resp.status === 401 || resp.status === 403) {
        res.status(422).json({
          ok: false,
          error: 'Deepgram rejected this API key (401/403). Check DEEPGRAM_API_KEY in Settings → Secrets.',
        });
        return;
      }
      if (!resp.ok) {
        const rawErr = await resp.text().catch(() => '');
        res.status(422).json({
          ok: false,
          error: `Deepgram check failed (${resp.status}): ${rawErr || 'Unexpected error'}`,
        });
        return;
      }
      const data = (await resp.json().catch(() => ({}))) as {
        projects?: Array<{ name?: string; project_id?: string }>;
      };
      const firstProject = data.projects?.[0]?.name;
      const fluxReady = await new Promise<boolean>((resolve) => {
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        try {
          const probe = new WebSocket(
            'wss://api.deepgram.com/v2/listen?model=flux-general-en&encoding=linear16&sample_rate=16000',
            { headers: { Authorization: `Token ${dgKey}` } },
          );
          const timer = setTimeout(() => {
            try {
              probe.close();
            } catch {
              // ignore
            }
            done(false);
          }, 2000);
          probe.on('open', () => {
            clearTimeout(timer);
            try {
              probe.close();
            } catch {
              // ignore
            }
            done(true);
          });
          probe.on('error', () => {
            clearTimeout(timer);
            done(false);
          });
          probe.on('close', () => {
            clearTimeout(timer);
            done(false);
          });
        } catch {
          done(false);
        }
      });
      res.json({
        ok: true,
        fluxAvailable: fluxReady,
        message: fluxReady
          ? firstProject
            ? `Connected to Deepgram (${firstProject}) — Flux Conversational + Nova-3 streaming STT ready.`
            : 'Connected to Deepgram — Flux Conversational + Nova-3 streaming STT ready.'
          : firstProject
            ? `Connected to Deepgram (${firstProject}) — Nova-3 streaming STT (~150ms) ready.`
            : 'Connected to Deepgram — Nova-3 streaming STT (~150ms) ready.',
      });
    } catch (err) {
      res.status(422).json({
        ok: false,
        error: `Could not reach Deepgram: ${err instanceof Error ? err.message : 'network error'}`,
      });
    }
  });

  app.get('/api/audio/:clipId', async (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).json({ error: 'Invalid clip identifier.' });
      return;
    }
    let clip = clipStore.get(cleanId);
    if (!clip && typeof req.query.t === 'string' && req.query.t) {
      const meta = verifySignedClipMeta(req.query.t);
      if (meta) {
        try {
          const regenerated = await synthesizeVoiceClip({
            text: meta.text,
            voiceProvider: meta.voiceProvider,
            voiceId: meta.voiceId,
            stylePrompt: meta.stylePrompt,
            baseVoiceName: meta.baseVoiceName,
          });
          const hydrated = {
            buffer: regenerated.buffer,
            mimeType: regenerated.mimeType,
            mulawBuffer: regenerated.mulawBuffer,
            createdAt: Date.now(),
          };
          clipStore.set(cleanId, hydrated);
          clip = hydrated;
        } catch (err) {
          console.warn('Cross-instance clip hydration failed:', err instanceof Error ? err.message : err);
        }
      }
    }
    if (!clip) {
      res.status(404).json({ error: 'Audio clip expired or not found.' });
      return;
    }
    let payloadBuffer = clip.buffer;
    let payloadMime = clip.mimeType;
    if (req.query.tel === '1' && clip.mimeType === 'audio/wav') {
      const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
      if (mulaw.length > 0) {
        payloadBuffer = mulawBufferToWav(mulaw);
        payloadMime = 'audio/wav';
      }
    }
    res.setHeader('Content-Type', payloadMime);
    res.setHeader('Content-Length', String(payloadBuffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(payloadBuffer);
  });

  app.all('/api/twilio/stream-twiml/:clipOrCall', (req, res) => {
    const rawParam = String(req.params.clipOrCall || 'live').replace(/\.(wav|mp3)$/i, '');
    const bodyParams = (req.body || {}) as Record<string, string>;
    const callSid = String(
      bodyParams.CallSid ||
        bodyParams.call_sid ||
        req.query.CallSid ||
        req.query.call_sid ||
        (rawParam.startsWith('CA') || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawParam) ? rawParam : ''),
    );
    const openingClipId = /^[a-f0-9]{16,40}$/.test(rawParam) ? rawParam : '';
    const openingMetaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const baseUrl = getBaseUrl(req);
    const wsBase = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');

    let rec = callSid ? liveCallStore.get(callSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    if (lamlCarrier === 'signalwire') {
      const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
      if (!sigCheck.ok) {
        res.status(401).type('text/xml').send('<Response><Reject/></Response>');
        return;
      }
    }
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';

    if (callSid) {
      if (rec) {
        if (rec.status === 'ringing') rec.status = 'active';
        rec.twimlStarted = true;
        rec.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        rec = {
          status: 'active',
          provider: lamlCarrier,
          direction: 'outbound',
          fromPhone:
            lamlCarrier === 'signalwire'
              ? getSignalWireConfig().fromNumber
              : process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          twimlStarted: true,
          updatedAt: Date.now(),
        };
        liveCallStore.set(callSid, rec);
      }
      void persistCallStatusToDb(callSid, 'active');
      broadcastCallStatus(
        {
          providerCallId: callSid,
          status: 'active',
          rawStatus: 'stream-connected',
          provider: lamlCarrier,
        },
        rec?.workspaceId,
      );
      notifyTwilioLinked(callSid);
      notifyEngineNotice(callSid, '');
    }

    const pendingDtmf = consumePendingDtmf(rec);
    const dtmfTag = pendingDtmf ? `<Play digits="${escapeXml(pendingDtmf)}"/>` : '';
    const streamToken = signMediaStreamToken(callSid || 'live', lamlCarrier);

    const paramsXml = [
      callSid ? `<Parameter name="callSid" value="${escapeXml(callSid)}" />` : '',
      openingClipId ? `<Parameter name="openingClipId" value="${escapeXml(openingClipId)}" />` : '',
      openingMetaToken && openingMetaToken.length <= 450
        ? `<Parameter name="openingMetaToken" value="${escapeXml(openingMetaToken)}" />`
        : '',
      `<Parameter name="carrier" value="${lamlCarrier}" />`,
      `<Parameter name="streamToken" value="${escapeXml(streamToken)}" />`,
      '<Parameter name="streamMode" value="bidirectional" />',
    ]
      .filter(Boolean)
      .join('');

    const loopRedirect = callSid
      ? `<Pause length="1"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';

    const streamAttrs =
      lamlCarrier === 'signalwire'
        ? `url="${escapeXml(`${wsBase}/api/twilio/media-stream?token=${encodeURIComponent(streamToken)}`)}" codec="PCMU@8000h"`
        : `url="${escapeXml(`${wsBase}/api/twilio/media-stream?token=${encodeURIComponent(streamToken)}`)}" statusCallback="${escapeXml(`${baseUrl}/api/twilio/stream-status`)}" statusCallbackMethod="POST"`;

    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfTag}<Connect><Stream ${streamAttrs}>${paramsXml}</Stream></Connect>${loopRedirect}</Response>`,
      );
  });

  app.all('/api/twilio/stream-status', (req, res) => {
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, StreamSid, StreamEvent, StreamErrorCode, StreamError } = params;
    if (StreamEvent === 'stream-error' || StreamErrorCode || StreamError) {
      console.warn(
        `[Twilio Stream] event=${StreamEvent || 'unknown'} call=${CallSid || ''} code=${StreamErrorCode || ''} error=${StreamError || ''}`,
      );
      if (CallSid) {
        const trackedStream = twilioLiveStreams.get(CallSid);
        if (!StreamSid || trackedStream?.streamSid === StreamSid) {
          twilioLiveStreams.delete(CallSid);
        }
        const browserSession = browserLiveSessions.get(CallSid);
        if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'engine_notice',
              message: `Media stream switched to call-loop fallback (${StreamErrorCode || 'WS reset'}) — your speech still delivers.`,
            }),
          );
        }
      }
    }
    res.status(200).type('text/xml').send('<Response></Response>');
  });

  app.all('/api/twilio/twiml/:clipId', (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    const callSid = String((req.body as Record<string, string>)?.CallSid || req.query.CallSid || '');
    const baseUrl = getBaseUrl(req);
    const existing = callSid ? liveCallStore.get(callSid) : undefined;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || existing?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';

    if (callSid) {
      if (existing) {
        if (existing.status === 'ringing') existing.status = 'active';
        existing.twimlStarted = true;
        existing.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        liveCallStore.set(callSid, {
          status: 'active',
          provider: lamlCarrier,
          direction: 'outbound',
          fromPhone:
            lamlCarrier === 'signalwire'
              ? getSignalWireConfig().fromNumber
              : process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          twimlStarted: true,
          updatedAt: Date.now(),
        });
      }
      notifyTwilioLinked(callSid);
    }
    const loopRedirect = callSid
      ? `<Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';

    if (cleanId === 'live') {
      res
        .status(200)
        .type('text/xml')
        .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${loopRedirect}</Response>`);
      return;
    }
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).type('text/xml').send('<Response><Say>Invalid audio reference.</Say></Response>');
      return;
    }
    const metaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const clip = clipStore.get(cleanId);
    const playTags: string[] = [
      `<Play>${escapeXml(buildAudioUrl(baseUrl, cleanId, clip?.mimeType || 'audio/wav', metaToken || undefined))}</Play>`,
    ];
    if (typeof req.query.q === 'string' && req.query.q) {
      for (const item of req.query.q.split(',').slice(0, 4)) {
        const colonIdx = item.indexOf(':');
        const extraId = (colonIdx >= 0 ? item.slice(0, colonIdx) : item).replace(/\.(wav|mp3)$/i, '');
        const extraTok = colonIdx >= 0 ? item.slice(colonIdx + 1) : '';
        if (/^[a-f0-9]{16,40}$/.test(extraId)) {
          const extraClip = clipStore.get(extraId);
          playTags.push(
            `<Play>${escapeXml(buildAudioUrl(baseUrl, extraId, extraClip?.mimeType || 'audio/wav', extraTok || undefined))}</Play>`,
          );
        }
      }
    }
    res
      .status(200)
      .type('text/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${playTags.join('')}${loopRedirect}</Response>`);
  });

  app.all('/api/twilio/call-loop/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    if (rec) rec.twimlStarted = true;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      clearPendingRetry(rec);
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    notifyTwilioLinked(callSid);
    const streamUrl = escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`);
    const pendingDtmf = consumePendingDtmf(rec);
    const dtmfTag = pendingDtmf ? `<Play digits="${escapeXml(pendingDtmf)}"/>` : '';
    const playTags: string[] = [];
    if (rec) {
      while (rec.pendingClipIds.length > 0 && playTags.length < 5) {
        const nextClip = shiftPendingClip(rec);
        if (!nextClip) break;
        const clip = clipStore.get(nextClip.clipId);
        const audioUrl = escapeXml(
          buildAudioUrl(baseUrl, nextClip.clipId, clip?.mimeType || 'audio/wav', nextClip.metaToken),
        );
        playTags.push(`<Play>${audioUrl}</Play>`);
      }
    }
    if (pendingDtmf || playTags.length > 0) {
      notifyEngineNotice(callSid, '');
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfTag}${playTags.join('')}<Redirect method="POST">${streamUrl}</Redirect></Response>`,
      );
  });

  app.all('/api/twilio/dtmf', (req, res) => {
    const callSid = String((req.body as Record<string, string>)?.CallSid || req.query.CallSid || '');
    const rec = callSid ? liveCallStore.get(callSid) : undefined;
    if (rec) rec.twimlStarted = true;
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const rawDigits = String((req.body as Record<string, string>)?.digits || req.query.digits || '');
    const cleanDigits = sanitizeDtmfDigits(rawDigits);
    const baseUrl = getBaseUrl(req);
    const streamRedirect = callSid
      ? `<Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect>`
      : '<Pause length="30"/>';
    const dtmfPlay = cleanDigits ? `<Play digits="${escapeXml(cleanDigits)}"/>` : '';
    res
      .status(200)
      .type('text/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${dtmfPlay}${streamRedirect}</Response>`);
  });

  app.all('/api/twilio/inbound-wait/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const carrierChoice = normalizeTelephonyProviderChoice(req.query.carrier);
    const lamlCarrier: 'twilio' | 'signalwire' =
      carrierChoice === 'signalwire' || rec?.provider === 'signalwire' ? 'signalwire' : 'twilio';
    const carrierSuffix = lamlCarrier === 'signalwire' ? '?carrier=signalwire' : '';
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      res
        .status(200)
        .type('text/xml')
        .send('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/><Hangup/></Response>');
      return;
    }
    if (rec?.status === 'active') {
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect></Response>`,
        );
      return;
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="2"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(callSid)}${carrierSuffix}`)}</Redirect></Response>`,
      );
  });

  app.post(
    '/api/voice/clone',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedRequest, res) => {
    try {
      const { audioBase64, mimeType, voiceName } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        voiceName?: string;
      };
      if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 12_000_000) {
        res.status(400).json({ error: 'Please provide a valid audio sample under 9 MB.' });
        return;
      }
      const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
      const safeMime =
        /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
      const safeName = typeof voiceName === 'string' && voiceName.trim() ? voiceName.trim().slice(0, 80) : 'Owner Voice';

      let transcript = '';
      let stylePrompt = 'Warm, natural, grounded business founder voice with measured pacing';
      let baseVoiceName: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr' = 'Charon';

      if (process.env.GEMINI_API_KEY) {
        try {
          const transcribeResp = await ttsAi.models.generateContent({
            model: 'gemini-3.5-transcribe',
            contents: {
              parts: [
                { inlineData: { mimeType: safeMime, data: audioBase64 } },
                { text: 'Transcribe this voice sample word for word.' },
              ],
            },
          });
          transcript = (transcribeResp.text || '').trim().slice(0, 1800);
        } catch (err) {
          console.warn('v1beta transcribe skipped, falling back to gemini-4-hydrogen:', err instanceof Error ? err.message : err);
        }

        try {
          const analysisResp = await withGeminiRetry(() =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: {
                parts: [
                  { inlineData: { mimeType: safeMime, data: audioBase64 } },
                  {
                    text: 'Listen to this audio sample. Transcribe what is said word for word, analyze the speaker vocal timbre, cadence, pitch range, and energy, recommend the closest base voice from Puck, Charon, Kore, Fenrir, Zephyr, and write a concise TTS speaking style instruction.',
                  },
                ],
              },
              config: {
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    transcript: { type: Type.STRING },
                    stylePrompt: { type: Type.STRING },
                    baseVoiceName: { type: Type.STRING },
                  },
                  required: ['stylePrompt', 'baseVoiceName'],
                },
              },
            }),
          );
          const parsed = JSON.parse((analysisResp.text || '{}').trim()) as {
            transcript?: string;
            stylePrompt?: string;
            baseVoiceName?: string;
          };
          if (!transcript && parsed.transcript) transcript = parsed.transcript.trim().slice(0, 1800);
          if (parsed.stylePrompt) stylePrompt = parsed.stylePrompt.slice(0, 900);
          if (parsed.baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(parsed.baseVoiceName)) {
            baseVoiceName = parsed.baseVoiceName as typeof baseVoiceName;
          }
        } catch (err) {
          console.warn('Gemini voice sample analysis fallback:', err);
        }
      }

      const audioBuffer = Buffer.from(audioBase64, 'base64');
      const status = getProviderStatus();
      let voiceProvider = 'gemini-voice-design';
      let voiceId = `gemini-${crypto.randomBytes(4).toString('hex')}`;

      if (status.activeVoiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY) {
        const form = new FormData();
        form.append('title', safeName);
        form.append('type', 'tts');
        form.append('train_mode', 'fast');
        form.append('visibility', 'private');
        form.append('voices', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');
        if (transcript) form.append('texts', transcript);

        const cloneResp = await fetch('https://api.fish.audio/model', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}` },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Fish Audio cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { _id?: string; id?: string };
        voiceId = cloneJson._id || cloneJson.id || voiceId;
        voiceProvider = 'fish-audio';
      } else if (status.activeVoiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) {
        const form = new FormData();
        form.append('name', safeName);
        form.append('language', 'en');
        form.append('mode', 'similarity');
        form.append('clip', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');

        const cloneResp = await fetch('https://api.cartesia.ai/voices/clone', {
          method: 'POST',
          headers: {
            'X-API-Key': process.env.CARTESIA_API_KEY,
            'Cartesia-Version': '2024-11-13',
          },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Cartesia cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { id?: string };
        voiceId = cloneJson.id || voiceId;
        voiceProvider = 'cartesia';
      } else if (status.activeVoiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY) {
        const form = new FormData();
        form.append('name', safeName);
        form.append('files', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');

        const cloneResp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
          method: 'POST',
          headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `ElevenLabs cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { voice_id?: string };
        voiceId = cloneJson.voice_id || voiceId;
        voiceProvider = 'elevenlabs';
      } else if (status.activeVoiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL) {
        const targetUrl = new URL('/clone', process.env.SELF_HOSTED_TTS_URL).toString();
        const form = new FormData();
        form.append('name', safeName);
        form.append('audio', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');
        const cloneResp = await fetch(targetUrl, { method: 'POST', body: form });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Self-hosted TTS cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { voice_id?: string };
        voiceId = cloneJson.voice_id || voiceId;
        voiceProvider = 'self-hosted';
      }

      res.json({
        voiceProvider,
        voiceId,
        voiceName: safeName,
        stylePrompt,
        baseVoiceName,
        transcript,
      });
    } catch (err) {
      console.error('Clone route error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Voice cloning failed.' });
    }
  });

  app.post('/api/voice/synthesize', requireAuth, async (req, res) => {
    try {
      const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
        text?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
        res.status(400).json({ error: 'Text to speak must be 1 to 2000 characters.' });
        return;
      }

      const clip = await synthesizeVoiceClip({
        text: text.trim(),
        voiceProvider: voiceProvider || getProviderStatus().activeVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType);

      res.json({
        clipId,
        audioBase64: clip.buffer.toString('base64'),
        mimeType: clip.mimeType,
        provider: clip.provider,
        estimatedCostCents: clip.estimatedCostCents,
      });
    } catch (err) {
      console.error('Synthesize error:', err);
      const formatted = formatFriendlyError(err, 'Speech synthesis failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post(
    '/api/calls/outbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const {
          toPhone,
          fromNumber,
          contactName,
          voiceMode,
          scriptText,
          audioBase64,
          mimeType,
          telephonyProvider,
          voiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
          sendDigits,
          previewOnly,
        } = req.body as {
          toPhone?: string;
          fromNumber?: string;
          contactName?: string;
          voiceMode?: 'cloned-live' | 'scripted-tts';
          scriptText?: string;
          audioBase64?: string;
          mimeType?: string;
          telephonyProvider?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
          sendDigits?: string;
          previewOnly?: boolean;
        };

        if (telephonyProvider !== undefined && !normalizeTelephonyProviderChoice(telephonyProvider)) {
          res.status(400).json({ error: 'Invalid telephonyProvider. Expected "telnyx", "twilio", or "signalwire".' });
          return;
        }
        const requestedTelephony = normalizeTelephonyProviderChoice(telephonyProvider);
        const baseUrl = getBaseUrl(req);
        await resolveTelnyxConnectionId(baseUrl);
        const status = getProviderStatus(baseUrl, requestedTelephony);
        const targetProvider = status.selectedTelephonyProvider;

        const requestedFromRaw =
          typeof fromNumber === 'string' && fromNumber.trim()
            ? fromNumber.trim()
            : req.workspace?.phone_number || '';
        const requestedFromE164 = requestedFromRaw ? toE164Phone(requestedFromRaw) : '';
        const hasValidCustomFrom = Boolean(requestedFromE164 && isValidPhone(requestedFromE164));

        const referenceFrom =
          (hasValidCustomFrom ? requestedFromE164 : '') ||
          status.fromNumber ||
          process.env.TELNYX_FROM_NUMBER ||
          process.env.TWILIO_FROM_NUMBER ||
          getSignalWireConfig().fromNumber ||
          '';
        const cleanedPhone = toE164Phone(toPhone || '', referenceFrom);
        if (!previewOnly && !isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 phone number (e.g., +15551234567).' });
          return;
        }

        let spokenText = typeof scriptText === 'string' ? scriptText.trim().slice(0, 2000) : '';
        if (!spokenText && audioBase64 && typeof audioBase64 === 'string' && audioBase64.length <= 8_000_000) {
          if (!process.env.GEMINI_API_KEY && !getDeepgramApiKey()) {
            res.status(500).json({ error: 'Speech transcription credentials are not configured.' });
            return;
          }
          const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
          const safeMime =
            /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
          spokenText = await transcribeAudioWithFallback(safeMime, audioBase64);
          if (!spokenText) {
            res.status(400).json({ error: 'No clear speech detected in your opening voice clip.' });
            return;
          }
        }

        if (!previewOnly) {
          if (targetProvider === 'telnyx' && !(status.telnyxConfigured || (status.telnyxApiKeyConfigured && status.telnyxConnectionIdConfigured && hasValidCustomFrom))) {
            const missing: string[] = [];
            if (!status.telnyxApiKeyConfigured) missing.push('TELNYX_API_KEY');
            if (!status.telnyxFromNumberConfigured && !hasValidCustomFrom) missing.push('caller number');
            if (!status.telnyxConnectionIdConfigured) missing.push('TELNYX_CONNECTION_ID');
            res.status(422).json({
              error:
                missing.length === 1 && missing[0] === 'TELNYX_CONNECTION_ID'
                  ? 'Call Server 1 needs its Voice App linked. Click Auto-Link Voice App or switch Call Server.'
                  : `Call Server 1 is missing ${missing.join(', ')}. Complete setup or purchase a dedicated number first.`,
            });
            return;
          }
          if (targetProvider === 'twilio' && !(status.twilioConfigured || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && hasValidCustomFrom))) {
            res.status(422).json({
              error:
                'Call Server 2 is missing required server credentials or an active phone number.',
            });
            return;
          }
          const swCfgCheck = getSignalWireConfig();
          const signalwireHasCredentials = Boolean(
            swCfgCheck.projectId &&
              swCfgCheck.apiToken &&
              swCfgCheck.spaceHost &&
              !swCfgCheck.invalidSpaceHost &&
              !swCfgCheck.invalidProjectIdFormat,
          );
          const signalwireReadyWithNumber = signalwireHasCredentials && Boolean(swCfgCheck.fromNumber || hasValidCustomFrom);
          if (targetProvider === 'signalwire' && !signalwireReadyWithNumber) {
            const swMissing = swCfgCheck.missing.filter(
              (m) => !(hasValidCustomFrom && m === 'SIGNALWIRE_FROM_NUMBER'),
            );
            res.status(422).json({
              error:
                swMissing.length > 0
                  ? `Call Server 3 is missing ${swMissing.join(', ')}. Complete server credentials or switch Call Server.`
                  : 'Call Server 3 requires an active phone number. Purchase one under Numbers & Balance first.',
            });
            return;
          }
        }

        let clip: Awaited<ReturnType<typeof synthesizeVoiceClip>> | null = null;
        let clipId = '';
        let openingMetaToken = '';
        let audioUrl = '';

        if (spokenText) {
          const chosenVoiceProvider = voiceProvider || status.activeVoiceProvider;
          clip = await synthesizeVoiceClip({
            text: spokenText,
            voiceProvider: chosenVoiceProvider,
            voiceId,
            stylePrompt,
            baseVoiceName,
          });
          clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
          openingMetaToken = signClipMeta({
            text: spokenText,
            voiceProvider: chosenVoiceProvider,
            voiceId,
            stylePrompt,
            baseVoiceName,
          });
          audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, openingMetaToken || undefined);
        }

        const voiceCostCents = clip?.estimatedCostCents ?? 0;
        const activeVoiceName = clip?.provider || voiceProvider || status.activeVoiceProvider;
        const safeVoiceMode = voiceMode === 'scripted-tts' ? 'scripted-tts' : 'cloned-live';
        const staffDisplayName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        const insertCallLog = async (params: {
          statusValue: string;
          telephony: string;
          providerCallId: string;
          estimatedCostCents: number;
        }): Promise<string> => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return '';
          try {
            const { data: logRow } = await getSupabaseAdmin()
              .from('call_logs')
              .insert({
                workspace_id: req.workspace.id,
                user_id: req.user.uid,
                contact_phone: cleanedPhone || (toPhone || 'Browser Audio Test'),
                contact_name: (contactName || cleanedPhone || toPhone || 'Audio Test').trim().slice(0, 120),
                direction: 'outbound',
                status: params.statusValue,
                voice_mode: safeVoiceMode,
                script_text: spokenText || '[Live AI-Converted Call]',
                duration_sec: 0,
                telephony_provider: params.telephony,
                voice_provider: activeVoiceName,
                provider_call_id: params.providerCallId,
                estimated_cost_cents: params.estimatedCostCents,
                staff_uid: req.user.uid,
                staff_name: staffDisplayName,
              })
              .select('id')
              .single();
            return logRow?.id ? String(logRow.id) : '';
          } catch {
            return '';
          }
        };

        if (!previewOnly && (status.activeTelephonyProvider || targetProvider)) {
          const reachability = await probePublicWebhookUrl(baseUrl);
          if (!reachability.reachable) {
            res.status(422).json({ error: reachability.message });
            return;
          }
        }

      const effectiveTelnyxConnectionId = getEffectiveTelnyxConnectionIdSync();
      if (
        !previewOnly &&
        (targetProvider === 'telnyx' ||
          (!targetProvider && status.activeTelephonyProvider === 'telnyx')) &&
        process.env.TELNYX_API_KEY &&
        effectiveTelnyxConnectionId
      ) {
        const telnyxStreamToken = signMediaStreamToken('outbound', 'telnyx');
        const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
        const telnyxFromE164 = await resolveCarrierFromNumber(
          'telnyx',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!telnyxFromE164) {
          res.status(422).json({
            error: 'Call Server 1 has no active caller ID number. Purchase or configure a Telnyx number first.',
          });
          return;
        }
        const telnyxPayload: Record<string, unknown> = {
          connection_id: effectiveTelnyxConnectionId,
          to: cleanedPhone,
          from: telnyxFromE164,
          webhook_url: `${baseUrl}/api/webhooks/telnyx/call`,
          stream_url: telnyxStreamUrl,
          stream_track: 'inbound_track',
          stream_codec: 'PCMU',
          stream_bidirectional_mode: 'rtp',
          stream_bidirectional_codec: 'PCMU',
          stream_bidirectional_target_legs: 'self',
        };
        const placeTelnyxCall = () =>
          fetch('https://api.telnyx.com/v2/calls', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(telnyxPayload),
          });
        let callResp = await placeTelnyxCall();
        let errText = callResp.ok ? '' : await callResp.text();
        if (
          !callResp.ok &&
          (errText.includes('10010') ||
            errText.includes('D38') ||
            errText.toLowerCase().includes('no outbound profile assigned'))
        ) {
          const autoAttached = await assignTelnyxOutboundVoiceProfile(
            process.env.TELNYX_API_KEY,
            effectiveTelnyxConnectionId,
            undefined,
            baseUrl,
          );
          if (autoAttached.ok) {
            callResp = await placeTelnyxCall();
            errText = callResp.ok ? '' : await callResp.text();
          }
        }
        if (!callResp.ok) {
          res.status(422).json({ error: `Call Server 1 outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { data?: { call_control_id?: string } };
        const providerCallId = callData.data?.call_control_id || '';
        const telnyxCost = Number((0.4 + voiceCostCents).toFixed(3));
        const logId = await insertCallLog({
          statusValue: 'ringing',
          telephony: 'telnyx',
          providerCallId,
          estimatedCostCents: telnyxCost,
        });
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'outbound',
            fromPhone: telnyxFromE164,
            toPhone: cleanedPhone,
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            callLogId: logId || undefined,
            pendingClipIds: [],
            pendingOpeningAudioUrl: audioUrl || undefined,
            pendingOpeningClipId: clipId || undefined,
            pendingOpeningMetaToken: openingMetaToken || undefined,
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'telnyx',
          voiceProvider: activeVoiceName,
          providerCallId,
          logId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: telnyxCost,
        });
        return;
      }

      if (
        !previewOnly &&
        (targetProvider === 'twilio' ||
          (!targetProvider && status.activeTelephonyProvider === 'twilio')) &&
        process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN
      ) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const twilioFromE164 = await resolveCarrierFromNumber(
          'twilio',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!twilioFromE164) {
          res.status(422).json({
            error: 'Call Server 2 has no active caller ID number. Purchase or configure a number first.',
          });
          return;
        }
        const twimlUrl =
          clipId && openingMetaToken
            ? `${baseUrl}/api/twilio/stream-twiml/${clipId}?t=${encodeURIComponent(openingMetaToken)}`
            : `${baseUrl}/api/twilio/stream-twiml/${clipId || 'live'}`;
        const body = new URLSearchParams({
          To: cleanedPhone,
          From: twilioFromE164,
          Url: twimlUrl,
          StatusCallback: `${baseUrl}/api/webhooks/twilio/call-status`,
        });
        const cleanInitialDigits = typeof sendDigits === 'string' ? sanitizeDtmfDigits(sendDigits) : '';
        if (cleanInitialDigits) {
          body.append('SendDigits', cleanInitialDigits);
        }
        body.append('StatusCallbackEvent', 'ringing');
        body.append('StatusCallbackEvent', 'answered');
        body.append('StatusCallbackEvent', 'completed');
        const callResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        if (!callResp.ok) {
          const errText = await callResp.text();
          res.status(422).json({ error: `Call Server 2 outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { sid?: string; status?: string };
        const providerCallId = callData.sid || '';
        const twilioCost = Number((1.3 + voiceCostCents).toFixed(3));
        const logId = await insertCallLog({
          statusValue: 'ringing',
          telephony: 'twilio',
          providerCallId,
          estimatedCostCents: twilioCost,
        });
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'twilio',
            direction: 'outbound',
            fromPhone: twilioFromE164,
            toPhone: cleanedPhone,
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            callLogId: logId || undefined,
            pendingClipIds: [],
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'twilio',
          voiceProvider: activeVoiceName,
          providerCallId,
          logId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: twilioCost,
        });
        return;
      }

      if (
        !previewOnly &&
        (status.activeTelephonyProvider === 'signalwire' || targetProvider === 'signalwire')
      ) {
        const sw = getSignalWireConfig();
        const swFromE164 = await resolveCarrierFromNumber(
          'signalwire',
          hasValidCustomFrom ? requestedFromE164 : '',
        );
        if (!swFromE164) {
          res.status(422).json({
            error: 'Call Server 3 has no active caller ID number. Purchase or configure a number first.',
          });
          return;
        }
        if (sw.projectId && sw.apiToken && sw.spaceHost) {
          const lamlParams = new URLSearchParams({ carrier: 'signalwire' });
          if (clipId && openingMetaToken) lamlParams.set('t', openingMetaToken);
          const lamlUrl = `${baseUrl}/api/twilio/stream-twiml/${clipId || 'live'}?${lamlParams.toString()}`;
          const body = new URLSearchParams({
            To: cleanedPhone,
            From: swFromE164,
            Url: lamlUrl,
            StatusCallback: `${baseUrl}/api/webhooks/signalwire/call-status`,
          });
          const cleanInitialDigits = typeof sendDigits === 'string' ? sanitizeDtmfDigits(sendDigits) : '';
          if (cleanInitialDigits) {
            body.append('SendDigits', cleanInitialDigits);
          }
          body.append('StatusCallbackEvent', 'ringing');
          body.append('StatusCallbackEvent', 'answered');
          body.append('StatusCallbackEvent', 'completed');
          const callResp = await fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Calls.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body,
            },
          );
          if (!callResp.ok) {
            const errText = await callResp.text();
            const isAuthErr =
              callResp.status === 401 ||
              callResp.status === 403 ||
              /unauthorized/i.test(errText);
            const friendlyErr = isAuthErr
              ? await diagnoseSignalWireAuthError(sw, errText, 'voice')
              : `Call Server 3 outbound call error: ${errText}`;
            res.status(422).json({ error: friendlyErr });
            return;
          }
          const callData = (await callResp.json()) as { sid?: string; status?: string };
          const providerCallId = callData.sid || '';
          const swCost = Number((0.45 + voiceCostCents).toFixed(3));
          const logId = await insertCallLog({
            statusValue: 'ringing',
            telephony: 'signalwire',
            providerCallId,
            estimatedCostCents: swCost,
          });
          if (providerCallId) {
            pruneLiveCalls();
            liveCallStore.set(providerCallId, {
              status: 'ringing',
              provider: 'signalwire',
              direction: 'outbound',
              fromPhone: swFromE164,
              toPhone: cleanedPhone,
              workspaceId: req.workspace!.id,
              ownerUserId: req.user!.uid,
              callLogId: logId || undefined,
              pendingClipIds: [],
              initiatedAt: Date.now(),
              notFoundPollCount: 0,
              updatedAt: Date.now(),
            });
          }
          res.json({
            mode: 'pstn',
            telephonyProvider: 'signalwire',
            voiceProvider: activeVoiceName,
            providerCallId,
            logId,
            initialStatus: 'ringing',
            clipId,
            transcript: spokenText,
            audioBase64: clip ? clip.buffer.toString('base64') : '',
            mimeType: clip ? clip.mimeType : '',
            estimatedCostCents: swCost,
          });
          return;
        }
      }

      const previewLogId = await insertCallLog({
        statusValue: 'local-preview',
        telephony: 'browser-audio',
        providerCallId: '',
        estimatedCostCents: voiceCostCents,
      });
      res.json({
        mode: 'local-preview',
        telephonyProvider: 'browser-audio',
        voiceProvider: activeVoiceName,
        providerCallId: '',
        logId: previewLogId,
        clipId,
        transcript: spokenText,
        audioBase64: clip ? clip.buffer.toString('base64') : '',
        mimeType: clip ? clip.mimeType : '',
        estimatedCostCents: voiceCostCents,
      });
    } catch (err) {
      console.error('Outbound call error:', err);
      const formatted = formatFriendlyError(err, 'Outbound call failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post(
    '/api/calls/:providerCallId/speak',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
          text?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
        };
        if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
          res.status(400).json({ error: 'Phrase text is required (1 to 2000 chars).' });
          return;
        }

        const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;
        const clip = await synthesizeVoiceClip({
          text: text.trim(),
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
        const baseUrl = getBaseUrl(req);
        const metaToken = signClipMeta({
          text: text.trim(),
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

        try {
          await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
        } catch (playErr) {
          res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
          return;
        }

        res.json({
          clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          provider: clip.provider,
          estimatedCostCents: clip.estimatedCostCents,
        });
      } catch (err) {
        console.error('Mid-call speak error:', err);
        const formatted = formatFriendlyError(err, 'Live voice speak failed.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/calls/:providerCallId/speak-audio',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const { audioBase64, mimeType, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
          audioBase64?: string;
          mimeType?: string;
          voiceProvider?: string;
          voiceId?: string;
          stylePrompt?: string;
          baseVoiceName?: string;
        };
        if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 8_000_000) {
          res.status(400).json({ error: 'Please provide a valid spoken audio clip.' });
          return;
        }
        if (!process.env.GEMINI_API_KEY) {
          res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
          return;
        }

        const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
        const safeMime =
          /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';

        const transcript = await transcribeAudioWithFallback(safeMime, audioBase64);
        if (!transcript) {
          res.status(400).json({ error: 'No clear speech detected. Please try speaking closer to the microphone.' });
          return;
        }

        const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;
        const clip = await synthesizeVoiceClip({
          text: transcript,
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
        const baseUrl = getBaseUrl(req);
        const metaToken = signClipMeta({
          text: transcript,
          voiceProvider: selectedVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

        try {
          await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
        } catch (playErr) {
          res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
          return;
        }

        res.json({
          transcript,
          clipId,
          audioBase64: clip.buffer.toString('base64'),
          mimeType: clip.mimeType,
          provider: clip.provider,
          estimatedCostCents: clip.estimatedCostCents,
        });
      } catch (err) {
        console.error('Mid-call speak-audio error:', err);
        const formatted = formatFriendlyError(err, 'Mic-to-cloned-voice failed.');
        res.status(formatted.status).json({ error: formatted.message });
      }
    },
  );

  app.post(
    '/api/calls/:providerCallId/dtmf',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const { digits } = req.body as { digits?: string };
        if (!digits || typeof digits !== 'string') {
          res.status(400).json({ error: 'Keypad digits are required.' });
          return;
        }
        const result = await sendDtmfToLiveCall({
          providerCallId,
          digits,
          baseUrl: getBaseUrl(req),
        });
        res.json({
          ok: true,
          digits: result.digits,
          queued: Boolean(result.queued),
          notice: result.notice || '',
        });
      } catch (err) {
        res.status(422).json({ error: err instanceof Error ? err.message : 'Could not send keypad tone.' });
      }
    },
  );

  app.get(
    '/api/calls/:providerCallId/status',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (!providerCallId || providerCallId === 'local') {
          res.json({ status: 'active', provider: 'browser-audio' });
          return;
        }
        const owns = await verifyUserOwnsCall({
          userId: req.user!.uid,
          workspaceId: req.workspace!.id,
          providerCallId,
          inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
        });
        if (!owns) {
          res.status(403).json({ error: 'You do not have access to this call.' });
          return;
        }
      const cached = liveCallStore.get(providerCallId);
      const forceLive = req.query.live === '1';
      if (cached && (cached.status === 'completed' || cached.status === 'failed')) {
        res.json({
          status: cached.status,
          rawStatus: cached.lastRawStatus || cached.status,
          provider: cached.provider,
          notificationSummary: cached.lastFailureDetail || '',
        });
        return;
      }
      if (cached && cached.status === 'active' && !forceLive && Date.now() - cached.updatedAt < 2500) {
        res.json({
          status: cached.status,
          rawStatus: cached.lastRawStatus || 'active',
          provider: cached.provider,
          streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
        });
        return;
      }

      const status = getProviderStatus();
      const laml = getLamlCallConfig(providerCallId);
      if (
        laml &&
        (cached?.provider === 'twilio' ||
          cached?.provider === 'signalwire' ||
          providerCallId.startsWith('CA') ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(providerCallId) ||
          (laml.provider === 'signalwire' && status.activeTelephonyProvider === 'signalwire'))
      ) {
        const state = await fetchTwilioCallState(laml, providerCallId, forceLive);
        if (!state.found && state.rawStatus === 'not-found') {
          const nfCount = (cached?.notFoundPollCount || 0) + 1;
          const ageMs = cached ? Date.now() - (cached.initiatedAt || cached.updatedAt) : 15_000;
          if (cached) {
            cached.notFoundPollCount = nfCount;
            if (state.notificationSummary) cached.lastFailureDetail = state.notificationSummary;
            cached.updatedAt = Date.now();
          }
          if (cached && (cached.status === 'ringing' || cached.status === 'active') && (nfCount < 4 || ageMs < 12_000)) {
            res.json({
              status: cached.status,
              rawStatus: 'lookup-pending',
              duration: 0,
              provider: laml.provider,
              streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
              notificationSummary: state.notificationSummary || cached.lastFailureDetail || '',
            });
            return;
          }
          if (cached && nfCount >= 4) {
            cached.status = 'completed';
            cached.lastRawStatus = cached.lastRawStatus || 'not-found';
          }
          res.json({
            status: 'completed',
            rawStatus: cached?.lastRawStatus || 'not-found',
            duration: 0,
            provider: laml.provider,
            streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
            notificationSummary: state.notificationSummary || cached?.lastFailureDetail || '',
          });
          return;
        }
        if (cached) {
          cached.notFoundPollCount = 0;
          cached.status = state.mappedStatus;
          cached.lastRawStatus = state.rawStatus || cached.lastRawStatus;
          if (state.notificationSummary) cached.lastFailureDetail = state.notificationSummary;
          cached.updatedAt = Date.now();
        }
        res.json({
          status: state.mappedStatus,
          rawStatus: state.rawStatus,
          duration: state.durationSec,
          provider: laml.provider,
          streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
          notificationSummary: state.notificationSummary || cached?.lastFailureDetail || '',
        });
        return;
      }

      if (
        (cached?.provider === 'telnyx' ||
          /^(v\d+:|call_)/i.test(providerCallId) ||
          (!cached && !laml && status.activeTelephonyProvider === 'telnyx')) &&
        process.env.TELNYX_API_KEY
      ) {
        const r = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}`, {
          headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` },
        });
        if (r.status === 404) {
          const nfCount = (cached?.notFoundPollCount || 0) + 1;
          const ageMs = cached ? Date.now() - (cached.initiatedAt || cached.updatedAt) : 15_000;
          if (cached) {
            cached.notFoundPollCount = nfCount;
            cached.updatedAt = Date.now();
          }
          if (cached && (cached.status === 'ringing' || cached.status === 'active') && (nfCount < 4 || ageMs < 12_000)) {
            res.json({
              status: cached.status,
              rawStatus: 'lookup-pending',
              provider: 'telnyx',
              streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached.twimlStarted),
              notificationSummary: cached.lastFailureDetail || '',
            });
            return;
          }
          if (cached && nfCount >= 4) {
            cached.status = 'completed';
            cached.lastRawStatus = cached.lastRawStatus || 'not-found';
          }
          res.json({
            status: 'completed',
            rawStatus: cached?.lastRawStatus || 'not-found',
            provider: 'telnyx',
            notificationSummary: cached?.lastFailureDetail || '',
          });
          return;
        }
        if (r.ok) {
          const data = (await r.json()) as {
            data?: { is_alive?: boolean; state?: string };
          };
          const state = (data.data?.state || '').toLowerCase();
          const isAlive = data.data?.is_alive;
          const mapped: LiveCallRecord['status'] =
            isAlive === false
              ? 'completed'
              : state === 'answered' || state === 'bridged' || state === 'parked' || state === 'active'
                ? 'active'
                : cached?.status || 'ringing';
          if (cached) {
            cached.notFoundPollCount = 0;
            cached.status = mapped;
            if (state) cached.lastRawStatus = state;
            cached.updatedAt = Date.now();
            if (
              mapped === 'active' &&
              cached.pendingOpeningAudioUrl &&
              !twilioLiveStreams.get(providerCallId)?.bidirectional &&
              Date.now() - cached.updatedAt >= 900
            ) {
              const openingUrl = cached.pendingOpeningAudioUrl;
              cached.pendingOpeningAudioUrl = undefined;
              cached.pendingOpeningClipId = undefined;
              cached.pendingOpeningMetaToken = undefined;
              void fetch(
                `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ audio_url: openingUrl }),
                },
              ).catch(() => {});
            }
          }
          res.json({
            status: mapped,
            rawStatus: state || cached?.lastRawStatus || '',
            provider: 'telnyx',
            streamConnected: Boolean(twilioLiveStreams.get(providerCallId) || cached?.twimlStarted),
            notificationSummary: cached?.lastFailureDetail || '',
          });
          return;
        }
      }

      res.json({
        status: cached?.status || 'ringing',
        rawStatus: cached?.lastRawStatus || '',
        provider: cached?.provider || 'unknown',
        notificationSummary: cached?.lastFailureDetail || '',
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Status check failed.' });
    }
  });

  app.get(
    '/api/calls/inbound/pending',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        pruneLiveCalls();
        const wsId = req.workspace!.id;
        const ownedNumberSet = new Set<string>();
        if (req.workspace?.phone_number) {
          ownedNumberSet.add(toE164Phone(req.workspace.phone_number) || req.workspace.phone_number);
        }
        if (isSupabaseServerConfigured()) {
          const { data: wsNums } = await getSupabaseAdmin()
            .from('phone_numbers')
            .select('phone_number')
            .eq('workspace_id', wsId)
            .eq('status', 'active');
          for (const row of wsNums || []) {
            if (row.phone_number) {
              ownedNumberSet.add(toE164Phone(String(row.phone_number)) || String(row.phone_number));
            }
          }
        }
        const pending: IncomingCallEvent[] = [];
        for (const [id, rec] of liveCallStore.entries()) {
          if (rec.direction === 'inbound' && rec.status === 'ringing' && !rec.declined) {
            if (rec.workspaceId && rec.workspaceId !== wsId) continue;
            const normTo = toE164Phone(rec.toPhone || '') || rec.toPhone || '';
            if (!rec.workspaceId && ownedNumberSet.size > 0 && normTo && !ownedNumberSet.has(normTo)) {
              continue;
            }
            pending.push({
              id,
              providerCallId: id,
              fromPhone: rec.fromPhone || 'Unknown caller',
              toPhone: rec.toPhone || '',
              provider: rec.provider,
              receivedAt: new Date(rec.updatedAt).toISOString(),
            });
          }
        }
      if (pending.length === 0) {
        const lamlCarriers: Array<{
          provider: 'twilio' | 'signalwire';
          accountsBaseUrl: string;
          authHeader: string;
        }> = [];
        if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const authToken = process.env.TWILIO_AUTH_TOKEN;
          lamlCarriers.push({
            provider: 'twilio',
            accountsBaseUrl: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}`,
            authHeader: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
          });
        }
        const sw = getSignalWireConfig();
        if (sw.projectId && sw.apiToken && sw.spaceHost) {
          lamlCarriers.push({
            provider: 'signalwire',
            accountsBaseUrl: `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}`,
            authHeader: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
          });
        }

        const nowMs = Date.now();
        for (const carrier of lamlCarriers) {
          const [ringRes, activeRes] = await Promise.all([
            fetch(`${carrier.accountsBaseUrl}/Calls.json?Status=ringing&PageSize=5`, {
              headers: { Authorization: carrier.authHeader },
            }).catch(() => null),
            fetch(`${carrier.accountsBaseUrl}/Calls.json?Status=in-progress&PageSize=5`, {
              headers: { Authorization: carrier.authHeader },
            }).catch(() => null),
          ]);
          const combinedCalls: Array<{
            sid?: string;
            from?: string;
            to?: string;
            direction?: string;
            status?: string;
            start_time?: string;
            date_created?: string;
          }> = [];
          if (ringRes?.ok) {
            const d = (await ringRes.json()) as { calls?: typeof combinedCalls };
            if (d.calls) combinedCalls.push(...d.calls);
          }
          if (activeRes?.ok) {
            const d = (await activeRes.json()) as { calls?: typeof combinedCalls };
            if (d.calls) {
              for (const c of d.calls) {
                const createdMs = c.date_created ? Date.parse(c.date_created) : 0;
                if (createdMs && nowMs - createdMs <= 35_000) {
                  combinedCalls.push(c);
                }
              }
            }
          }
          const seen = new Set<string>();
          for (const c of combinedCalls) {
            if (!c.sid || seen.has(c.sid)) continue;
            seen.add(c.sid);
            if (c.direction?.includes('inbound')) {
              const existing = liveCallStore.get(c.sid);
              if (existing?.declined || existing?.status === 'active' || existing?.status === 'completed') {
                continue;
              }
              if (!existing) {
                liveCallStore.set(c.sid, {
                  status: 'ringing',
                  provider: carrier.provider,
                  direction: 'inbound',
                  fromPhone: c.from || 'Unknown caller',
                  toPhone: c.to || '',
                  pendingClipIds: [],
                  updatedAt: Date.now(),
                });
              }
              pending.push({
                id: c.sid,
                providerCallId: c.sid,
                fromPhone: c.from || 'Unknown caller',
                toPhone: c.to || '',
                provider: carrier.provider,
                receivedAt: new Date().toISOString(),
              });
            }
          }
        }
      }
      res.json({ pending });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Pending call lookup failed.' });
    }
  });

  app.post(
    '/api/calls/inbound/:providerCallId/answer',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        const baseUrl = getBaseUrl(req);
        let rec = liveCallStore.get(providerCallId);
        if (rec?.workspaceId && rec.workspaceId !== req.workspace!.id) {
          res.status(403).json({ error: 'This incoming call belongs to another workspace.' });
          return;
        }
        const swCfg = getSignalWireConfig();
        if (rec) {
          rec.status = 'active';
          rec.workspaceId = rec.workspaceId || req.workspace!.id;
          rec.ownerUserId = req.user!.uid;
          rec.updatedAt = Date.now();
        } else if (providerCallId.startsWith('CA')) {
          pruneLiveCalls();
          rec = {
            status: 'active',
            provider: 'twilio',
            direction: 'inbound',
            fromPhone: '',
            toPhone: req.workspace?.phone_number || process.env.TWILIO_FROM_NUMBER || '',
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            pendingClipIds: [],
            updatedAt: Date.now(),
          };
          liveCallStore.set(providerCallId, rec);
        } else if (
          /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(providerCallId) &&
          swCfg.projectId &&
          swCfg.apiToken &&
          swCfg.spaceHost
        ) {
          pruneLiveCalls();
          rec = {
            status: 'active',
            provider: 'signalwire',
            direction: 'inbound',
            fromPhone: '',
            toPhone: req.workspace?.phone_number || swCfg.fromNumber,
            workspaceId: req.workspace!.id,
            ownerUserId: req.user!.uid,
            pendingClipIds: [],
            updatedAt: Date.now(),
          };
          liveCallStore.set(providerCallId, rec);
        }

      const laml = getLamlCallConfig(providerCallId);
      if (
        (rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) &&
        laml
      ) {
        const carrierQs = laml.provider === 'signalwire' ? '?carrier=signalwire' : '';
        const sendAnswerUpdate = () =>
          fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({
                Url: `${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(providerCallId)}${carrierQs}`,
                Method: 'POST',
              }),
            },
          );

        let ansResp = await sendAnswerUpdate();
        if (!ansResp.ok) {
          let state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => ({
            found: false,
            mappedStatus: 'completed' as const,
            rawStatus: 'not-found',
            durationSec: 0,
            notificationSummary: '',
          }));
          if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            ansResp = await sendAnswerUpdate();
            if (!ansResp.ok) {
              state = await fetchTwilioCallState(laml, providerCallId, true).catch(() => state);
            }
          }
          if (!ansResp.ok) {
            if (state.found && (state.mappedStatus === 'active' || state.mappedStatus === 'ringing')) {
              if (rec) {
                rec.status = 'ringing';
                rec.updatedAt = Date.now();
              }
              res.status(409).json({
                error:
                  `Caller is on ${laml.label}’s verification prompt right now. Keep this popup open and click Answer once connected.`,
              });
              return;
            }
            if (rec) {
              rec.status = 'completed';
              rec.updatedAt = Date.now();
            }
            broadcastCallStatus({ providerCallId, status: 'completed', rawStatus: 'caller-hung-up', provider: laml.provider });
            res.status(410).json({ error: 'Caller hung up before the call could be answered.' });
            return;
          }
        }
      } else if (rec?.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
        const telnyxStreamToken = signMediaStreamToken(providerCallId, 'telnyx');
        const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
        const ansResp = await fetch(
          `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/answer`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              stream_url: telnyxStreamUrl,
              stream_track: 'inbound_track',
              stream_codec: 'PCMU',
              stream_bidirectional_mode: 'rtp',
              stream_bidirectional_codec: 'PCMU',
              stream_bidirectional_sampling_rate: 8000,
              stream_bidirectional_target_legs: 'self',
            }),
          },
        );
        if (!ansResp.ok) {
          const errText = await ansResp.text();
          res.status(422).json({ error: `Call Server 1 answer error: ${errText}` });
          return;
        }
      }
      let inboundLogId = '';
      if (isSupabaseServerConfigured() && req.workspace?.id && req.user?.uid) {
        try {
          const staffDisplayName =
            req.workspaceMember?.display_name || req.user.displayName || req.user.email || 'Member';
          const { data: logRow } = await getSupabaseAdmin()
            .from('call_logs')
            .insert({
              workspace_id: req.workspace.id,
              user_id: req.user.uid,
              contact_phone: rec?.fromPhone || 'Unknown caller',
              contact_name: rec?.fromPhone || 'Incoming Caller',
              direction: 'inbound',
              status: 'active',
              voice_mode: 'cloned-live',
              script_text: '[Answered Incoming Call]',
              duration_sec: 0,
              telephony_provider: rec?.provider || 'local-preview',
              voice_provider: req.workspace.voice_provider || 'self-hosted',
              provider_call_id: providerCallId,
              estimated_cost_cents: 0,
              staff_uid: req.user.uid,
              staff_name: staffDisplayName,
            })
            .select('id')
            .single();
          inboundLogId = logRow?.id ? String(logRow.id) : '';
          if (rec && inboundLogId) rec.callLogId = inboundLogId;
        } catch {
          // non-fatal log insert
        }
      }
      broadcastCallStatus(
        {
          providerCallId,
          status: 'active',
          provider: rec?.provider || 'local-preview',
        },
        req.workspace!.id,
      );
      res.json({ ok: true, status: 'active', logId: inboundLogId });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to answer call.' });
    }
  });

  app.post(
    '/api/calls/inbound/:providerCallId/decline',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        const rec = liveCallStore.get(providerCallId);
        if (rec?.workspaceId && rec.workspaceId !== req.workspace!.id) {
          res.status(403).json({ error: 'This incoming call belongs to another workspace.' });
          return;
        }
        if (rec) {
          clearPendingRetry(rec);
          rec.declined = true;
          rec.status = 'completed';
          rec.updatedAt = Date.now();
        }
        const laml = getLamlCallConfig(providerCallId);
        if ((rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) && laml) {
          await fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Status: 'completed' }),
            },
          ).catch(() => {});
        } else if (rec?.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
          await fetch(
            `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/reject`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ cause: 'USER_BUSY' }),
            },
          ).catch(() => {});
        }
        broadcastCallStatus(
          {
            providerCallId,
            status: 'completed',
            provider: rec?.provider || 'local-preview',
          },
          req.workspace!.id,
        );
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decline call.' });
      }
    },
  );

  app.post(
    '/api/calls/test-inbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    (req: AuthedWorkspaceRequest, res) => {
      const { fromPhone, toPhone } = req.body as { fromPhone?: string; toPhone?: string };
      const id = `sim_${crypto.randomBytes(6).toString('hex')}`;
      const event: IncomingCallEvent = {
        id,
        providerCallId: id,
        fromPhone: fromPhone || '+15552104821',
        toPhone: toPhone || req.workspace?.phone_number || getProviderStatus().fromNumber || 'Workspace Line',
        provider: 'local-preview',
        receivedAt: new Date().toISOString(),
      };
      pruneLiveCalls();
      liveCallStore.set(id, {
        status: 'ringing',
        provider: 'local-preview',
        direction: 'inbound',
        fromPhone: event.fromPhone,
        toPhone: event.toPhone,
        workspaceId: req.workspace!.id,
        ownerUserId: req.user!.uid,
        pendingClipIds: [],
        updatedAt: Date.now(),
      });
      broadcastIncomingCall(event, req.workspace!.id);
      res.json({ ok: true, event });
    },
  );

  app.post(
    '/api/calls/:providerCallId/hangup',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const providerCallId = req.params.providerCallId;
        if (providerCallId && providerCallId !== 'local') {
          const owns = await verifyUserOwnsCall({
            userId: req.user!.uid,
            workspaceId: req.workspace!.id,
            providerCallId,
            inMemoryOwnerId: liveCallStore.get(providerCallId)?.ownerUserId,
          });
          if (!owns) {
            res.status(403).json({ error: 'You do not have access to this call.' });
            return;
          }
        }
        const rec = liveCallStore.get(providerCallId);
        if (rec) {
          clearPendingRetry(rec);
          rec.status = 'completed';
          rec.updatedAt = Date.now();
        }
        if (providerCallId && providerCallId !== 'local') {
          void persistCallStatusToDb(providerCallId, 'completed');
        }
      const activeStream = twilioLiveStreams.get(providerCallId);
      if (activeStream) {
        twilioLiveStreams.delete(providerCallId);
        try {
          activeStream.ws.close();
        } catch {
          // ignore
        }
      }
      if (providerCallId && providerCallId !== 'local') {
        const laml = getLamlCallConfig(providerCallId);
        if ((rec?.provider === 'twilio' || rec?.provider === 'signalwire' || providerCallId.startsWith('CA')) && laml) {
          await fetch(
            `${laml.accountsBaseUrl}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: laml.authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Status: 'completed' }),
            },
          ).catch(() => {});
        } else if ((rec?.provider === 'telnyx' || (!rec && !laml)) && process.env.TELNYX_API_KEY) {
          await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
          }).catch(() => {});
        }
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Hangup failed.' });
    }
  });

  app.post(
    '/api/sms/send',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const { toPhone, fromNumber, contactName, body, telephonyProvider } = req.body as {
          toPhone?: string;
          fromNumber?: string;
          contactName?: string;
          body?: string;
          telephonyProvider?: string;
        };
        if (telephonyProvider !== undefined && !normalizeTelephonyProviderChoice(telephonyProvider)) {
          res.status(400).json({ error: 'Invalid telephonyProvider. Expected "telnyx", "twilio", or "signalwire".' });
          return;
        }
        const requestedTelephony = normalizeTelephonyProviderChoice(telephonyProvider);
        const status = getProviderStatus(undefined, requestedTelephony);
        const targetProvider = status.selectedTelephonyProvider;
        const requestedFromRaw =
          typeof fromNumber === 'string' && fromNumber.trim()
            ? fromNumber.trim()
            : req.workspace?.phone_number || '';
        const requestedFromE164 = requestedFromRaw ? toE164Phone(requestedFromRaw) : '';
        const hasValidCustomFrom = Boolean(requestedFromE164 && isValidPhone(requestedFromE164));

        const referenceFrom =
          (hasValidCustomFrom ? requestedFromE164 : '') ||
          status.fromNumber ||
          process.env.TELNYX_FROM_NUMBER ||
          process.env.TWILIO_FROM_NUMBER ||
          getSignalWireConfig().fromNumber ||
          '';
        const cleanedPhone = toE164Phone(toPhone || '', referenceFrom);
        if (!isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 recipient phone number.' });
          return;
        }
        if (!body || typeof body !== 'string' || !body.trim() || body.length > 1600) {
          res.status(400).json({ error: 'Message body must be 1 to 1600 characters.' });
          return;
        }

        const staffName =
          req.workspaceMember?.display_name || req.user?.displayName || req.user?.email || 'Member';
        const persistOutboundSms = async (params: {
          provider: string;
          providerMessageId: string;
          statusValue: string;
          costCents: number;
        }): Promise<string> => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return '';
          try {
            const { data: smsRow } = await getSupabaseAdmin()
              .from('sms_messages')
              .insert({
                workspace_id: req.workspace.id,
                contact_phone: cleanedPhone,
                contact_name: (contactName || cleanedPhone).trim().slice(0, 120),
                direction: 'outbound',
                body: body.trim().slice(0, 1600),
                status: params.statusValue,
                provider: params.provider,
                provider_message_id: params.providerMessageId,
                cost_cents: params.costCents,
                handled_by_uid: req.user.uid,
                handled_by_name: staffName,
              })
              .select('id')
              .single();
            return smsRow?.id ? String(smsRow.id) : '';
          } catch {
            return '';
          }
        };

        if (targetProvider === 'telnyx' && !(status.telnyxSmsConfigured || (status.telnyxApiKeyConfigured && hasValidCustomFrom))) {
          const missing: string[] = [];
          if (!status.telnyxApiKeyConfigured) missing.push('TELNYX_API_KEY');
          if (!status.telnyxFromNumberConfigured && !hasValidCustomFrom) missing.push('caller number');
          res.status(422).json({
            error: `Call Server 1 is missing ${missing.join(' and ')}. Complete setup or purchase a dedicated number first.`,
          });
          return;
        }
        if (targetProvider === 'twilio' && !(status.twilioConfigured || (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && hasValidCustomFrom))) {
          res.status(422).json({
            error:
              'Call Server 2 is missing required server credentials or an active phone number.',
          });
          return;
        }
        const swSmsCheck = getSignalWireConfig();
        const swSmsCredentials = Boolean(
          swSmsCheck.projectId &&
            swSmsCheck.apiToken &&
            swSmsCheck.spaceHost &&
            !swSmsCheck.invalidSpaceHost &&
            !swSmsCheck.invalidProjectIdFormat,
        );
        if (targetProvider === 'signalwire' && !(swSmsCredentials && Boolean(swSmsCheck.fromNumber || hasValidCustomFrom))) {
          const missing = swSmsCheck.missing.filter(
            (m) => !(hasValidCustomFrom && m === 'SIGNALWIRE_FROM_NUMBER'),
          );
          res.status(422).json({
            error:
              missing.length > 0
                ? `Call Server 3 is missing ${missing.join(', ')}. Complete server credentials or switch Call Server.`
                : 'Call Server 3 requires an active phone number. Purchase one under Numbers & Balance first.',
          });
          return;
        }
        if (
          (status.activeTelephonyProvider === 'telnyx' ||
            (targetProvider === 'telnyx' && (status.telnyxSmsConfigured || hasValidCustomFrom))) &&
          process.env.TELNYX_API_KEY
        ) {
          const telnyxFromE164 =
            (hasValidCustomFrom ? requestedFromE164 : '') ||
            toE164Phone(process.env.TELNYX_FROM_NUMBER || '') ||
            (process.env.TELNYX_FROM_NUMBER || '').trim();
          const smsResp = await fetch('https://api.telnyx.com/v2/messages', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: telnyxFromE164,
              to: cleanedPhone,
              text: body.trim(),
            }),
          });
          if (!smsResp.ok) {
            const errText = await smsResp.text();
            res.status(422).json({ error: `Call Server 1 SMS error: ${errText}` });
            return;
          }
          const smsJson = (await smsResp.json()) as { data?: { id?: string } };
          const providerMessageId = smsJson.data?.id || '';
          const smsId = await persistOutboundSms({
            provider: 'telnyx',
            providerMessageId,
            statusValue: 'sent',
            costCents: 0.4,
          });
          res.json({
            mode: 'pstn',
            provider: 'telnyx',
            providerMessageId,
            smsId,
            status: 'sent',
            costCents: 0.4,
          });
          return;
        }

        if (
          (status.activeTelephonyProvider === 'twilio' || (targetProvider === 'twilio' && hasValidCustomFrom)) &&
          process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN
        ) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const authToken = process.env.TWILIO_AUTH_TOKEN;
          const twilioFromE164 =
            (hasValidCustomFrom ? requestedFromE164 : '') ||
            process.env.TWILIO_FROM_NUMBER ||
            '';
          const form = new URLSearchParams({
            To: cleanedPhone,
            From: twilioFromE164,
            Body: body.trim(),
          });
          const smsResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
          });
          if (!smsResp.ok) {
            const errText = await smsResp.text();
            res.status(422).json({ error: `Call Server 2 SMS error: ${errText}` });
            return;
          }
          const smsJson = (await smsResp.json()) as { sid?: string };
          const providerMessageId = smsJson.sid || '';
          const smsId = await persistOutboundSms({
            provider: 'twilio',
            providerMessageId,
            statusValue: 'sent',
            costCents: 0.79,
          });
          res.json({
            mode: 'pstn',
            provider: 'twilio',
            providerMessageId,
            smsId,
            status: 'sent',
            costCents: 0.79,
          });
          return;
        }

        if (status.activeTelephonyProvider === 'signalwire' || targetProvider === 'signalwire') {
          const sw = getSignalWireConfig();
          const swFromE164 =
            (hasValidCustomFrom ? requestedFromE164 : '') ||
            toE164Phone(sw.fromNumber) ||
            sw.fromNumber;
          if (sw.projectId && sw.apiToken && sw.spaceHost && swFromE164) {
            const form = new URLSearchParams({
              To: cleanedPhone,
              From: swFromE164,
              Body: body.trim(),
            });
            const smsResp = await fetch(
              `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/Messages.json`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: form,
              },
            );
            if (!smsResp.ok) {
              const errText = await smsResp.text();
              const isAuthErr =
                smsResp.status === 401 ||
                smsResp.status === 403 ||
                /unauthorized/i.test(errText);
              const friendlyErr = isAuthErr
                ? await diagnoseSignalWireAuthError(sw, errText, 'sms')
                : `Call Server 3 SMS error: ${errText}`;
              res.status(422).json({ error: friendlyErr });
              return;
            }
            const smsJson = (await smsResp.json()) as { sid?: string };
            const providerMessageId = smsJson.sid || '';
            const smsId = await persistOutboundSms({
              provider: 'signalwire',
              providerMessageId,
              statusValue: 'sent',
              costCents: 0.45,
            });
            res.json({
              mode: 'pstn',
              provider: 'signalwire',
              providerMessageId,
              smsId,
              status: 'sent',
              costCents: 0.45,
            });
            return;
          }
        }

        const smsId = await persistOutboundSms({
          provider: 'local-log',
          providerMessageId: '',
          statusValue: 'queued',
          costCents: 0,
        });
        res.json({
          mode: 'local-log',
          provider: 'local-log',
          providerMessageId: '',
          smsId,
          status: 'queued',
          costCents: 0,
        });
      } catch (err) {
        console.error('SMS send error:', err);
        res.status(500).json({ error: err instanceof Error ? err.message : 'SMS send failed.' });
      }
    },
  );

  app.get('/api/billing/balance', requireAuth, async (_req, res) => {
    try {
      const carriers: Record<
        string,
        {
          configured: boolean;
          balance?: string;
          currency?: string;
          availableCredit?: string;
          creditLimit?: string;
          status?: string;
          error?: string;
        }
      > = {};

      const tasks: Promise<void>[] = [];

      const telnyxKey = (process.env.TELNYX_API_KEY || '').trim();
      if (telnyxKey) {
        tasks.push(
          (async () => {
            try {
              const r = await fetch('https://api.telnyx.com/v2/balance', {
                headers: { Authorization: `Bearer ${telnyxKey}` },
                signal: AbortSignal.timeout(6000),
              });
              if (!r.ok) {
                const t = await r.text().catch(() => '');
                carriers.telnyx = {
                  configured: true,
                  error: `HTTP ${r.status}${t ? `: ${t.slice(0, 120)}` : ''}`,
                };
                return;
              }
              const json = (await r.json()) as {
                data?: {
                  balance?: string;
                  currency?: string;
                  available_credit?: string;
                  credit_limit?: string;
                };
              };
              carriers.telnyx = {
                configured: true,
                balance: json.data?.balance ?? '0.00',
                currency: json.data?.currency || 'USD',
                availableCredit: json.data?.available_credit,
                creditLimit: json.data?.credit_limit,
                status: 'connected',
              };
            } catch (err) {
              carriers.telnyx = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 1 balance check failed.',
              };
            }
          })(),
        );
      }

      const twilioSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const twilioToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (twilioSid && twilioToken) {
        tasks.push(
          (async () => {
            try {
              const r = await fetch(
                `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioSid)}/Balance.json`,
                {
                  headers: {
                    Authorization: `Basic ${Buffer.from(`${twilioSid}:${twilioToken}`).toString('base64')}`,
                  },
                  signal: AbortSignal.timeout(6000),
                },
              );
              if (!r.ok) {
                const t = await r.text().catch(() => '');
                carriers.twilio = {
                  configured: true,
                  error: `HTTP ${r.status}${t ? `: ${t.slice(0, 120)}` : ''}`,
                };
                return;
              }
              const json = (await r.json()) as { balance?: string; currency?: string };
              carriers.twilio = {
                configured: true,
                balance: json.balance ?? '0.00',
                currency: json.currency || 'USD',
                status: 'connected',
              };
            } catch (err) {
              carriers.twilio = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 2 balance check failed.',
              };
            }
          })(),
        );
      }

      const sw = getSignalWireConfig();
      const swPat = stripWrappingQuotes(
        process.env.SIGNALWIRE_PAT || process.env.SIGNALWIRE_PERSONAL_ACCESS_TOKEN || '',
      );
      if (sw.spaceHost && ((sw.projectId && sw.apiToken) || swPat)) {
        tasks.push(
          (async () => {
            try {
              if (swPat) {
                const patResp = await fetch(`https://${sw.spaceHost}/api/space/balance`, {
                  headers: {
                    Authorization: `Basic ${Buffer.from(`:${swPat}`).toString('base64')}`,
                  },
                  signal: AbortSignal.timeout(6000),
                }).catch(() => null);
                if (patResp?.ok) {
                  const patJson = (await patResp.json().catch(() => ({}))) as {
                    current_balance?: number | string;
                    balance_in_microdollars?: number;
                    currency?: string;
                  };
                  const parsedBal =
                    patJson.current_balance !== undefined
                      ? Number(patJson.current_balance)
                      : patJson.balance_in_microdollars !== undefined
                        ? Number(patJson.balance_in_microdollars) / 1_000_000
                        : NaN;
                  if (Number.isFinite(parsedBal)) {
                    carriers.signalwire = {
                      configured: true,
                      balance: parsedBal.toFixed(2),
                      currency: patJson.currency || 'USD',
                      status: 'connected',
                    };
                    return;
                  }
                }
              }

              if (sw.projectId && sw.apiToken) {
                const r = await fetch(
                  `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}.json`,
                  {
                    headers: {
                      Authorization: `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`,
                    },
                    signal: AbortSignal.timeout(6000),
                  },
                );
                if (!r.ok) {
                  carriers.signalwire = {
                    configured: true,
                    error: `HTTP ${r.status}`,
                  };
                  return;
                }
                const json = (await r.json()) as { status?: string; friendly_name?: string };
                carriers.signalwire = {
                  configured: true,
                  status: json.status || 'active',
                };
              }
            } catch (err) {
              carriers.signalwire = {
                configured: true,
                error: err instanceof Error ? err.message : 'Call Server 3 account check failed.',
              };
            }
          })(),
        );
      }

      await Promise.all(tasks);
      res.json({ carriers, fetchedAt: new Date().toISOString() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Balance lookup failed.' });
    }
  });

  app.get(
    '/api/numbers/search',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req, res) => {
    try {
      const requestedProvider = normalizeTelephonyProviderChoice(req.query.provider);
      const status = getProviderStatus(getBaseUrl(req), requestedProvider);
      const carrier = requestedProvider || status.activeTelephonyProvider || status.selectedTelephonyProvider;
      const countryRaw = typeof req.query.country === 'string' ? req.query.country.trim().toUpperCase() : 'US';
      const country = /^[A-Z]{2}$/.test(countryRaw) ? countryRaw : 'US';
      const areaCode = typeof req.query.areaCode === 'string' ? req.query.areaCode.replace(/\D/g, '').slice(0, 6) : '';
      const regionRaw = typeof req.query.region === 'string' ? req.query.region.trim().toUpperCase() : '';
      const stateRegion = /^[A-Z]{2}$/.test(regionRaw) ? regionRaw : '';
      const numberTypeRaw = typeof req.query.numberType === 'string' ? req.query.numberType.trim().toLowerCase() : 'local';
      const numberType: 'local' | 'tollfree' = numberTypeRaw === 'tollfree' || numberTypeRaw === 'toll_free' ? 'tollfree' : 'local';
      const contains = typeof req.query.contains === 'string' ? req.query.contains.replace(/[^A-Za-z0-9*]/g, '').slice(0, 12) : '';

      if (!carrier) {
        res.status(422).json({ error: 'Configure Call Server 1, Call Server 2, or Call Server 3 credentials first to search live phone numbers.' });
        return;
      }

      const formatRegionLabel = (city?: string, stateOrRegion?: string) => {
        const parts = [city?.trim(), stateOrRegion?.trim()].filter(Boolean) as string[];
        if (parts.length === 0) return country;
        if (parts.length === 1 && parts[0].length === 2 && country) {
          return `${parts[0]}, ${country}`;
        }
        return parts.join(', ');
      };

      const diversifyByRegion = <T extends { phoneNumber: string; region: string }>(items: T[], maxItems = 12): T[] => {
        if (items.length <= maxItems) return items;
        const buckets = new Map<string, T[]>();
        for (const item of items) {
          const key = item.region || 'other';
          const list = buckets.get(key) || [];
          list.push(item);
          buckets.set(key, list);
        }
        const out: T[] = [];
        const seen = new Set<string>();
        let added = true;
        while (out.length < maxItems && added) {
          added = false;
          for (const list of buckets.values()) {
            const next = list.shift();
            if (next && !seen.has(next.phoneNumber)) {
              seen.add(next.phoneNumber);
              out.push(next);
              added = true;
              if (out.length >= maxItems) break;
            }
          }
        }
        return out;
      };

      if (carrier === 'telnyx') {
        const apiKey = (process.env.TELNYX_API_KEY || '').trim();
        if (!apiKey) {
          res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
          return;
        }
        const qs = new URLSearchParams({
          'filter[country_code]': country,
          'filter[limit]': '20',
          'filter[phone_number_type]': numberType === 'tollfree' ? 'toll_free' : 'local',
        });
        qs.append('filter[features][]', 'voice');
        qs.append('filter[features][]', 'sms');
        if (areaCode) qs.set('filter[national_destination_code]', areaCode);
        if (stateRegion && numberType === 'local' && (country === 'US' || country === 'CA')) {
          qs.set('filter[administrative_area]', stateRegion);
        }
        if (contains) qs.set('filter[phone_number][contains]', contains);
        const r = await fetch(`https://api.telnyx.com/v2/available_phone_numbers?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(9000),
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          res.status(422).json({ error: `Call Server 1 number search failed (${r.status}): ${errText.slice(0, 220)}` });
          return;
        }
        const json = (await r.json()) as {
          data?: Array<{
            phone_number?: string;
            region_information?: Array<{ region_name?: string; region_type?: string }>;
            cost_information?: { monthly_cost?: string; upfront_cost?: string; currency?: string };
            features?: Array<{ name?: string }>;
          }>;
        };
        const rawResults = (json.data || [])
          .filter((item) => item.phone_number)
          .map((item) => {
            const monthlyDollars = Number(item.cost_information?.monthly_cost || '1.00') || 1.0;
            const upfrontDollars = Number(item.cost_information?.upfront_cost || '0') || 0;
            const regions = (item.region_information || [])
              .map((ri) => ri.region_name)
              .filter(Boolean);
            const featNames = new Set((item.features || []).map((f) => f.name || ''));
            return {
              phoneNumber: item.phone_number!,
              region: regions.slice(0, 2).join(', ') || country,
              provider: 'telnyx' as const,
              monthlyCostCents: Math.max(0, Math.round(monthlyDollars * 100)),
              upfrontCostCents: Math.max(0, Math.round(upfrontDollars * 100)),
              voiceEnabled: featNames.size === 0 || featNames.has('voice'),
              smsEnabled: featNames.size === 0 || featNames.has('sms'),
            };
          });
        const results = !areaCode && !stateRegion ? diversifyByRegion(rawResults, 12) : rawResults.slice(0, 12);
        res.json({ provider: 'telnyx', country, results });
        return;
      }

      if (carrier === 'twilio') {
        const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
        const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
        if (!sid || !token) {
          res.status(422).json({ error: 'Call Server 2 credentials are not configured.' });
          return;
        }
        const authHeader = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
        const endpointKind = numberType === 'tollfree' ? 'TollFree' : 'Local';
        const qs = new URLSearchParams({ PageSize: '20', VoiceEnabled: 'true', SmsEnabled: 'true' });
        if (areaCode) qs.set('AreaCode', areaCode);
        if (stateRegion && numberType === 'local' && (country === 'US' || country === 'CA')) {
          qs.set('InRegion', stateRegion);
        }
        if (contains) qs.set('Contains', contains);
        const [numResp, priceResp] = await Promise.all([
          fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/AvailablePhoneNumbers/${encodeURIComponent(country)}/${endpointKind}.json?${qs.toString()}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(9000) },
          ),
          fetch(
            `https://pricing.twilio.com/v1/PhoneNumbers/Countries/${encodeURIComponent(country)}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(4000) },
          ).catch(() => null),
        ]);
        if (!numResp.ok) {
          const errText = await numResp.text().catch(() => '');
          res.status(422).json({ error: `Call Server 2 number search failed (${numResp.status}): ${errText.slice(0, 220)}` });
          return;
        }
        let localMonthlyCents = country === 'US' || country === 'CA' ? 115 : 200;
        if (priceResp?.ok) {
          try {
            const pj = (await priceResp.json()) as {
              phone_number_prices?: Array<{ number_type?: string; current_price?: string }>;
            };
            const targetPriceType = numberType === 'tollfree' ? 'toll free' : 'local';
            const localPrice = pj.phone_number_prices?.find((p) => p.number_type === targetPriceType);
            if (localPrice?.current_price) {
              localMonthlyCents = Math.max(0, Math.round(Number(localPrice.current_price) * 100));
            }
          } catch {
            // keep default estimate
          }
        }
        const json = (await numResp.json()) as {
          available_phone_numbers?: Array<{
            phone_number?: string;
            locality?: string;
            region?: string;
            capabilities?: { voice?: boolean; SMS?: boolean; sms?: boolean };
          }>;
        };
        const rawResults = (json.available_phone_numbers || [])
          .filter((item) => item.phone_number)
          .map((item) => ({
            phoneNumber: item.phone_number!,
            region: formatRegionLabel(item.locality, item.region),
            provider: 'twilio' as const,
            monthlyCostCents: localMonthlyCents,
            upfrontCostCents: 0,
            voiceEnabled: item.capabilities?.voice !== false,
            smsEnabled: item.capabilities?.SMS !== false && item.capabilities?.sms !== false,
          }));
        const results = !areaCode && !stateRegion ? diversifyByRegion(rawResults, 12) : rawResults.slice(0, 12);
        res.json({ provider: 'twilio', country, results });
        return;
      }

      if (carrier === 'signalwire') {
        const sw = getSignalWireConfig();
        if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
          res.status(422).json({ error: 'Call Server 3 credentials are missing.' });
          return;
        }
        const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        const monthlyCents = numberType === 'tollfree' ? 200 : country === 'US' || country === 'CA' ? 85 : 150;
        const lamlKind = numberType === 'tollfree' ? 'TollFree' : 'Local';

        const fetchSignalWireLaml = async (inRegion?: string, pageSize = '24') => {
          const lamlQs = new URLSearchParams({ PageSize: pageSize });
          if (areaCode) lamlQs.set('AreaCode', areaCode);
          if (inRegion && numberType === 'local' && (country === 'US' || country === 'CA')) {
            lamlQs.set('InRegion', inRegion);
          }
          if (contains) lamlQs.set('Contains', contains);
          return fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/AvailablePhoneNumbers/${encodeURIComponent(country)}/${lamlKind}.json?${lamlQs.toString()}`,
            { headers: { Authorization: authHeader }, signal: AbortSignal.timeout(8000) },
          ).catch(() => null);
        };

        type SwNumberResult = {
          phoneNumber: string;
          region: string;
          provider: 'signalwire';
          monthlyCostCents: number;
          upfrontCostCents: number;
          voiceEnabled: boolean;
          smsEnabled: boolean;
        };

        const mapLamlPayload = (json: {
          available_phone_numbers?: Array<{
            phone_number?: string;
            locality?: string;
            region?: string;
            capabilities?: { voice?: boolean; sms?: boolean; SMS?: boolean };
          }>;
        }): SwNumberResult[] =>
          (json.available_phone_numbers || [])
            .filter((item) => item.phone_number)
            .map((item) => ({
              phoneNumber: item.phone_number!,
              region: formatRegionLabel(item.locality, item.region),
              provider: 'signalwire' as const,
              monthlyCostCents: monthlyCents,
              upfrontCostCents: 0,
              voiceEnabled: item.capabilities?.voice !== false,
              smsEnabled: item.capabilities?.SMS !== false && item.capabilities?.sms !== false,
            }));

        // 1. Try LaML compatibility inventory first
        const lamlResp = await fetchSignalWireLaml(stateRegion || undefined, !areaCode && !stateRegion ? '36' : '20');
        if (lamlResp?.ok) {
          const json = (await lamlResp.json()) as {
            available_phone_numbers?: Array<{
              phone_number?: string;
              locality?: string;
              region?: string;
              capabilities?: { voice?: boolean; sms?: boolean; SMS?: boolean };
            }>;
          };
          let lamlResults = mapLamlPayload(json);

          // SignalWire unfiltered US Local searches often sort CA numbers first; pull NY/TX/FL samples in parallel when user didn't filter
          if (
            lamlResults.length > 0 &&
            country === 'US' &&
            numberType === 'local' &&
            !areaCode &&
            !stateRegion
          ) {
            const uniqueRegions = new Set(lamlResults.map((r) => r.region));
            if (uniqueRegions.size <= 1) {
              const extraStates = ['NY', 'TX', 'FL', 'IL'];
              const extraResps = await Promise.all(
                extraStates.map((st) =>
                  fetchSignalWireLaml(st, '4')
                    .then(async (r) => (r?.ok ? mapLamlPayload((await r.json()) as never) : []))
                    .catch(() => [] as SwNumberResult[]),
                ),
              );
              const merged = [...lamlResults];
              for (const batch of extraResps) {
                merged.push(...batch);
              }
              lamlResults = diversifyByRegion(merged, 12);
            } else {
              lamlResults = diversifyByRegion(lamlResults, 12);
            }
          }

          if (lamlResults.length > 0) {
            res.json({ provider: 'signalwire', country, results: lamlResults.slice(0, 12) });
            return;
          }
        }

        // 2. Fallback to native Relay REST inventory with exact SignalWire parameter names
        const fetchSignalWireRelay = async (regionFilter?: string, maxRes = '30') => {
          const relayQs = new URLSearchParams({
            max_results: maxRes,
            number_type: numberType,
          });
          if (areaCode) relayQs.set('areacode', areaCode);
          if (regionFilter && numberType === 'local') relayQs.set('region', regionFilter);
          if (contains) relayQs.set('contains', contains);
          return fetch(
            `https://${sw.spaceHost}/api/relay/rest/phone_numbers/search?${relayQs.toString()}`,
            { headers: { Authorization: authHeader, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) },
          );
        };

        const mapRelayPayload = (relayJson: {
          data?: Array<{
            e164?: string;
            phone_number?: string;
            region?: string;
            city?: string;
            state?: string;
            rate_center?: string;
            capabilities?: string[];
          }>;
        }): SwNumberResult[] =>
          (relayJson.data || [])
            .filter((item) => item.e164 || item.phone_number)
            .map((item) => {
              const caps = Array.isArray(item.capabilities) ? new Set(item.capabilities) : null;
              return {
                phoneNumber: (item.e164 || item.phone_number)!,
                region: formatRegionLabel(item.city || item.rate_center, item.state || item.region),
                provider: 'signalwire' as const,
                monthlyCostCents: monthlyCents,
                upfrontCostCents: 0,
                voiceEnabled: !caps || caps.has('voice'),
                smsEnabled: !caps || caps.has('sms'),
              };
            });

        const relayResp = await fetchSignalWireRelay(stateRegion || undefined, !areaCode && !stateRegion ? '36' : '20');
        if (!relayResp.ok) {
          const errText = await relayResp.text().catch(() => '');
          if (relayResp.status === 402 || relayResp.status === 403 || lamlResp?.status === 402 || lamlResp?.status === 403) {
            res.status(422).json({
              error:
                'Call Server 3 number inventory requires an active upgraded billing plan and Numbers scope on your API token.',
            });
            return;
          }
          res.status(422).json({
            error: `Call Server 3 number search failed (${relayResp.status}): ${errText.slice(0, 220)}`,
          });
          return;
        }
        const relayJson = (await relayResp.json()) as {
          data?: Array<{
            e164?: string;
            phone_number?: string;
            region?: string;
            city?: string;
            state?: string;
            rate_center?: string;
            capabilities?: string[];
          }>;
        };
        let results = mapRelayPayload(relayJson);
        if (
          results.length > 0 &&
          country === 'US' &&
          numberType === 'local' &&
          !areaCode &&
          !stateRegion
        ) {
          const uniqueRegions = new Set(results.map((r) => r.region));
          if (uniqueRegions.size <= 1) {
            const extraStates = ['NY', 'TX', 'FL', 'IL'];
            const extraResps = await Promise.all(
              extraStates.map((st) =>
                fetchSignalWireRelay(st, '4')
                  .then(async (r) => (r.ok ? mapRelayPayload((await r.json()) as never) : []))
                  .catch(() => [] as SwNumberResult[]),
              ),
            );
            const merged = [...results];
            for (const batch of extraResps) {
              merged.push(...batch);
            }
            results = diversifyByRegion(merged, 12);
          } else {
            results = diversifyByRegion(results, 12);
          }
        }
        res.json({ provider: 'signalwire', country, results: results.slice(0, 12) });
        return;
      }

      res.status(400).json({ error: 'Unsupported call server.' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Number search failed.' });
    }
  });

  app.post(
    '/api/numbers/buy',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res) => {
      try {
        const { phoneNumber, provider, friendlyName, monthlyCostCents } = req.body as {
          phoneNumber?: string;
          provider?: string;
          friendlyName?: string;
          monthlyCostCents?: number;
        };
        const cleanedPhone = toE164Phone(phoneNumber || '');
        if (!isValidPhone(cleanedPhone)) {
          res.status(400).json({ error: 'Enter a valid E.164 phone number to purchase.' });
          return;
        }
        const chosenProvider = normalizeTelephonyProviderChoice(provider) || getProviderStatus(getBaseUrl(req)).activeTelephonyProvider;
        if (!chosenProvider) {
          res.status(422).json({ error: 'No Call Server is configured yet.' });
          return;
        }
        const baseUrl = getBaseUrl(req);
        const safeLabel = typeof friendlyName === 'string' && friendlyName.trim()
          ? friendlyName.trim().slice(0, 80)
          : `Kall ${cleanedPhone}`;
        const hasPublicHttps =
          baseUrl.startsWith('https://') &&
          !baseUrl.includes('localhost') &&
          !baseUrl.includes('127.') &&
          !baseUrl.includes('ais-dev-');

        const persistPurchasedNumber = async (params: {
          phone: string;
          label: string;
          carrier: string;
          providerNumberId: string;
          costCents: number;
          voiceEnabled: boolean;
          smsEnabled: boolean;
        }) => {
          if (!isSupabaseServerConfigured() || !req.workspace?.id || !req.user?.uid) return;
          try {
            const admin = getSupabaseAdmin();
            await admin.from('phone_numbers').insert({
              workspace_id: req.workspace.id,
              phone_number: params.phone,
              friendly_name: params.label,
              telephony_provider: params.carrier,
              provider_number_id: params.providerNumberId,
              monthly_cost_cents: params.costCents,
              status: 'active',
              voice_enabled: params.voiceEnabled,
              sms_enabled: params.smsEnabled,
              purchased_by: req.user.uid,
            });
            await admin
              .from('workspaces')
              .update({
                phone_number: params.phone,
                telephony_provider: params.carrier,
                updated_at: new Date().toISOString(),
              })
              .eq('id', req.workspace.id);
          } catch {
            // non-fatal DB persist
          }
        };

        if (chosenProvider === 'telnyx') {
          const apiKey = (process.env.TELNYX_API_KEY || '').trim();
          if (!apiKey) {
            res.status(422).json({ error: 'Call Server 1 credentials are not configured.' });
            return;
          }
          const resolved = await resolveTelnyxConnectionId(baseUrl, true);
          const orderBody: Record<string, unknown> = {
            phone_numbers: [{ phone_number: cleanedPhone }],
          };
          if (resolved.connectionId) {
            orderBody.connection_id = resolved.connectionId;
          }
          const orderResp = await fetch('https://api.telnyx.com/v2/number_orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(orderBody),
          });
          if (!orderResp.ok) {
            const errText = await orderResp.text().catch(() => '');
            res.status(422).json({ error: `Call Server 1 purchase error (${orderResp.status}): ${errText.slice(0, 240)}` });
            return;
          }
          const orderJson = (await orderResp.json()) as {
            data?: { id?: string; phone_numbers?: Array<{ id?: string; phone_number?: string }> };
          };
          let providerNumberId = orderJson.data?.phone_numbers?.[0]?.id || orderJson.data?.id || '';
          try {
            const lookup = await fetch(
              `https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(cleanedPhone)}`,
              { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(4000) },
            );
            if (lookup.ok) {
              const lJson = (await lookup.json()) as { data?: Array<{ id?: string; connection_id?: string }> };
              const foundId = lJson.data?.[0]?.id;
              if (foundId) {
                providerNumberId = foundId;
                if (resolved.connectionId && lJson.data?.[0]?.connection_id !== resolved.connectionId) {
                  await fetch(`https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(foundId)}`, {
                    method: 'PATCH',
                    headers: {
                      Authorization: `Bearer ${apiKey}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ connection_id: resolved.connectionId }),
                  }).catch(() => {});
                }
              }
            }
          } catch {
            // non-fatal post-order connection link lookup
          }
          const finalCost = typeof monthlyCostCents === 'number' && monthlyCostCents >= 0 ? Math.round(monthlyCostCents) : 100;
          await persistPurchasedNumber({
            phone: cleanedPhone,
            label: safeLabel,
            carrier: 'telnyx',
            providerNumberId,
            costCents: finalCost,
            voiceEnabled: true,
            smsEnabled: true,
          });
          res.json({
            ok: true,
            phoneNumber: cleanedPhone,
            friendlyName: safeLabel,
            provider: 'telnyx',
            providerNumberId,
            monthlyCostCents: finalCost,
            voiceEnabled: true,
            smsEnabled: true,
          });
          return;
        }

        if (chosenProvider === 'twilio') {
          const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
          const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
          if (!sid || !token) {
            res.status(422).json({ error: 'Call Server 2 credentials are not configured.' });
            return;
          }
          const form = new URLSearchParams({
            PhoneNumber: cleanedPhone,
            FriendlyName: safeLabel,
          });
          if (hasPublicHttps) {
            form.set('VoiceUrl', `${baseUrl}/api/webhooks/twilio/call`);
            form.set('VoiceMethod', 'POST');
            form.set('SmsUrl', `${baseUrl}/api/webhooks/twilio/sms`);
            form.set('SmsMethod', 'POST');
            form.set('StatusCallback', `${baseUrl}/api/webhooks/twilio/call-status`);
          }
          const buyResp = await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/IncomingPhoneNumbers.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form,
            },
          );
          if (!buyResp.ok) {
            const errText = await buyResp.text().catch(() => '');
            res.status(422).json({ error: `Call Server 2 purchase error (${buyResp.status}): ${errText.slice(0, 240)}` });
            return;
          }
          const buyJson = (await buyResp.json()) as {
            sid?: string;
            phone_number?: string;
            friendly_name?: string;
            capabilities?: { voice?: boolean; sms?: boolean };
          };
          const finalCost = typeof monthlyCostCents === 'number' && monthlyCostCents >= 0 ? Math.round(monthlyCostCents) : 115;
          const finalPhone = buyJson.phone_number || cleanedPhone;
          const finalLabel = buyJson.friendly_name || safeLabel;
          const finalId = buyJson.sid || '';
          const voiceEnabled = buyJson.capabilities?.voice !== false;
          const smsEnabled = buyJson.capabilities?.sms !== false;
          await persistPurchasedNumber({
            phone: finalPhone,
            label: finalLabel,
            carrier: 'twilio',
            providerNumberId: finalId,
            costCents: finalCost,
            voiceEnabled,
            smsEnabled,
          });
          res.json({
            ok: true,
            phoneNumber: finalPhone,
            friendlyName: finalLabel,
            provider: 'twilio',
            providerNumberId: finalId,
            monthlyCostCents: finalCost,
            voiceEnabled,
            smsEnabled,
          });
          return;
        }

        if (chosenProvider === 'signalwire') {
          const sw = getSignalWireConfig();
          if (!sw.projectId || !sw.apiToken || !sw.spaceHost) {
            res.status(422).json({ error: 'Call Server 3 credentials are not configured.' });
            return;
          }
          const authHeader = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;

          // 1. Try Compatibility (LaML) purchase endpoint
          const form = new URLSearchParams({
            PhoneNumber: cleanedPhone,
            FriendlyName: safeLabel,
          });
          if (hasPublicHttps) {
            form.set('VoiceUrl', `${baseUrl}/api/webhooks/signalwire/call`);
            form.set('VoiceMethod', 'POST');
            form.set('SmsUrl', `${baseUrl}/api/webhooks/signalwire/sms`);
            form.set('SmsMethod', 'POST');
            form.set('StatusCallback', `${baseUrl}/api/webhooks/signalwire/call-status`);
          }
          const lamlBuyResp = await fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json`,
            {
              method: 'POST',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form,
            },
          ).catch(() => null);

          if (lamlBuyResp?.ok) {
            const buyJson = (await lamlBuyResp.json()) as {
              sid?: string;
              phone_number?: string;
              friendly_name?: string;
            };
            const finalCost = typeof monthlyCostCents === 'number' && monthlyCostCents >= 0 ? Math.round(monthlyCostCents) : 85;
            const finalPhone = buyJson.phone_number || cleanedPhone;
            const finalLabel = buyJson.friendly_name || safeLabel;
            const finalId = buyJson.sid || '';
            await persistPurchasedNumber({
              phone: finalPhone,
              label: finalLabel,
              carrier: 'signalwire',
              providerNumberId: finalId,
              costCents: finalCost,
              voiceEnabled: true,
              smsEnabled: true,
            });
            res.json({
              ok: true,
              phoneNumber: finalPhone,
              friendlyName: finalLabel,
              provider: 'signalwire',
              providerNumberId: finalId,
              monthlyCostCents: finalCost,
              voiceEnabled: true,
              smsEnabled: true,
            });
            return;
          }

          const lamlErrText = lamlBuyResp ? await lamlBuyResp.text().catch(() => '') : '';

          // 2. Fallback to native Relay REST number purchase + LaML webhook binding
          const relayBuyResp = await fetch(
            `https://${sw.spaceHost}/api/relay/rest/phone_numbers`,
            {
              method: 'POST',
              headers: {
                Authorization: authHeader,
                'Content-Type': 'application/json',
                Accept: 'application/json',
              },
              body: JSON.stringify({ number: cleanedPhone }),
            },
          );
          if (!relayBuyResp.ok) {
            const relayErrText = await relayBuyResp.text().catch(() => '');
            if (
              relayBuyResp.status === 402 ||
              relayBuyResp.status === 403 ||
              lamlBuyResp?.status === 402 ||
              lamlBuyResp?.status === 403
            ) {
              res.status(422).json({
                error:
                  'Call Server 3 requires an upgraded billing plan and Numbers scope on the API token before purchasing numbers.',
              });
              return;
            }
            const detail = relayErrText || lamlErrText;
            res.status(422).json({
              error: `Call Server 3 purchase error (${relayBuyResp.status}): ${detail.slice(0, 240)}`,
            });
            return;
          }

          const relayJson = (await relayBuyResp.json()) as {
            id?: string;
            number?: string;
            name?: string;
          };
          const purchasedId = relayJson.id || '';
          if (purchasedId) {
            const updatePayload: Record<string, string> = { name: safeLabel };
            if (hasPublicHttps) {
              updatePayload.call_handler = 'laml_webhooks';
              updatePayload.call_laml_webhook_url = `${baseUrl}/api/webhooks/signalwire/call`;
              updatePayload.message_handler = 'laml_webhooks';
              updatePayload.message_laml_webhook_url = `${baseUrl}/api/webhooks/signalwire/sms`;
            }
            await fetch(
              `https://${sw.spaceHost}/api/relay/rest/phone_numbers/${encodeURIComponent(purchasedId)}`,
              {
                method: 'PUT',
                headers: {
                  Authorization: authHeader,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(updatePayload),
              },
            ).catch(() => {});
          }

          const finalCost = typeof monthlyCostCents === 'number' && monthlyCostCents >= 0 ? Math.round(monthlyCostCents) : 85;
          const finalPhone = relayJson.number || cleanedPhone;
          const finalLabel = relayJson.name || safeLabel;
          await persistPurchasedNumber({
            phone: finalPhone,
            label: finalLabel,
            carrier: 'signalwire',
            providerNumberId: purchasedId,
            costCents: finalCost,
            voiceEnabled: true,
            smsEnabled: true,
          });
          res.json({
            ok: true,
            phoneNumber: finalPhone,
            friendlyName: finalLabel,
            provider: 'signalwire',
            providerNumberId: purchasedId,
            monthlyCostCents: finalCost,
            voiceEnabled: true,
            smsEnabled: true,
          });
          return;
        }

        res.status(400).json({ error: 'Unsupported call server.' });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Number purchase failed.' });
      }
    },
  );

  app.get(
    '/api/numbers/owned',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (_req, res) => {
    try {
      const owned: Array<{
        phoneNumber: string;
        friendlyName: string;
        provider: TelephonyCarrier;
        providerNumberId: string;
        voiceEnabled: boolean;
        smsEnabled: boolean;
      }> = [];
      const seenNumbers = new Set<string>();
      const pushOwned = (entry: (typeof owned)[number]) => {
        const key = `${entry.provider}:${entry.phoneNumber}`;
        if (!entry.phoneNumber || seenNumbers.has(key)) return;
        seenNumbers.add(key);
        owned.push(entry);
      };
      const tasks: Promise<void>[] = [];

      const telnyxKey = (process.env.TELNYX_API_KEY || '').trim();
      if (telnyxKey) {
        tasks.push(
          fetch('https://api.telnyx.com/v2/phone_numbers?page[size]=25', {
            headers: { Authorization: `Bearer ${telnyxKey}` },
            signal: AbortSignal.timeout(5000),
          })
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                data?: Array<{ id?: string; phone_number?: string }>;
              };
              for (const n of j.data || []) {
                if (n.phone_number) {
                  pushOwned({
                    phoneNumber: n.phone_number,
                    friendlyName: n.phone_number,
                    provider: 'telnyx',
                    providerNumberId: n.id || '',
                    voiceEnabled: true,
                    smsEnabled: true,
                  });
                }
              }
            })
            .catch(() => {}),
        );
      }

      const twilioSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
      const twilioToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (twilioSid && twilioToken) {
        tasks.push(
          fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioSid)}/IncomingPhoneNumbers.json?PageSize=25`,
            {
              headers: {
                Authorization: `Basic ${Buffer.from(`${twilioSid}:${twilioToken}`).toString('base64')}`,
              },
              signal: AbortSignal.timeout(5000),
            },
          )
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                incoming_phone_numbers?: Array<{
                  sid?: string;
                  phone_number?: string;
                  friendly_name?: string;
                  capabilities?: { voice?: boolean; sms?: boolean };
                }>;
              };
              for (const n of j.incoming_phone_numbers || []) {
                if (n.phone_number) {
                  pushOwned({
                    phoneNumber: n.phone_number,
                    friendlyName: n.friendly_name || n.phone_number,
                    provider: 'twilio',
                    providerNumberId: n.sid || '',
                    voiceEnabled: n.capabilities?.voice !== false,
                    smsEnabled: n.capabilities?.sms !== false,
                  });
                }
              }
            })
            .catch(() => {}),
        );
      }

      const sw = getSignalWireConfig();
      if (sw.projectId && sw.apiToken && sw.spaceHost) {
        const swAuth = `Basic ${Buffer.from(`${sw.projectId}:${sw.apiToken}`).toString('base64')}`;
        tasks.push(
          fetch(
            `https://${sw.spaceHost}/api/laml/2010-04-01/Accounts/${encodeURIComponent(sw.projectId)}/IncomingPhoneNumbers.json?PageSize=25`,
            {
              headers: { Authorization: swAuth },
              signal: AbortSignal.timeout(5000),
            },
          )
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                incoming_phone_numbers?: Array<{
                  sid?: string;
                  phone_number?: string;
                  friendly_name?: string;
                }>;
              };
              for (const n of j.incoming_phone_numbers || []) {
                if (n.phone_number) {
                  pushOwned({
                    phoneNumber: n.phone_number,
                    friendlyName: n.friendly_name || n.phone_number,
                    provider: 'signalwire',
                    providerNumberId: n.sid || '',
                    voiceEnabled: true,
                    smsEnabled: true,
                  });
                }
              }
            })
            .catch(() => {}),
        );
        tasks.push(
          fetch(`https://${sw.spaceHost}/api/relay/rest/phone_numbers?page_size=25`, {
            headers: { Authorization: swAuth, Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
          })
            .then(async (r) => {
              if (!r.ok) return;
              const j = (await r.json()) as {
                data?: Array<{
                  id?: string;
                  number?: string;
                  name?: string;
                  capabilities?: string[];
                }>;
              };
              for (const n of j.data || []) {
                if (n.number) {
                  const caps = Array.isArray(n.capabilities) ? new Set(n.capabilities) : null;
                  pushOwned({
                    phoneNumber: n.number,
                    friendlyName: n.name || n.number,
                    provider: 'signalwire',
                    providerNumberId: n.id || '',
                    voiceEnabled: !caps || caps.has('voice'),
                    smsEnabled: !caps || caps.has('sms'),
                  });
                }
              }
            })
            .catch(() => {}),
        );
      }

      await Promise.all(tasks);
      res.json({ numbers: owned, owned });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Could not fetch owned numbers.' });
    }
  });

  app.get(
    '/api/webhooks/stream',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    (req: AuthedWorkspaceRequest, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      res.write('event: ready\ndata: {"ok":true}\n\n');
      const client = {
        res,
        workspaceId: req.workspace!.id,
        userId: req.user!.uid,
      };
      sseClients.add(client);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(client);
        }
      }, 25_000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(client);
      });
    },
  );

  app.post('/api/webhooks/telnyx/sms', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).json({ error: 'Invalid webhook secret.' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          id?: string;
          from?: { phone_number?: string };
          to?: Array<{ phone_number?: string }>;
          text?: string;
        };
      };
    };
    const msg = payload?.data?.payload;
    if (payload?.data?.event_type === 'message.received' && msg?.from?.phone_number && msg?.text) {
      const toPhone = msg.to?.[0]?.phone_number || '';
      const wsId = await persistInboundSmsToDb({
        fromPhone: msg.from.phone_number,
        toPhone,
        body: msg.text.slice(0, 1600),
        provider: 'telnyx',
        providerMessageId: msg.id || '',
      });
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone: msg.from.phone_number,
          toPhone,
          body: msg.text.slice(0, 1600),
          provider: 'telnyx',
          providerMessageId: msg.id || '',
          receivedAt: new Date().toISOString(),
        },
        wsId,
      );
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/sms', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { From, To, Body, MessageSid } = params;
    if (From && Body) {
      const wsId = await persistInboundSmsToDb({
        fromPhone: From,
        toPhone: To || '',
        body: Body.slice(0, 1600),
        provider: 'twilio',
        providerMessageId: MessageSid || '',
      });
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone: From,
          toPhone: To || '',
          body: Body.slice(0, 1600),
          provider: 'twilio',
          providerMessageId: MessageSid || '',
          receivedAt: new Date().toISOString(),
        },
        wsId,
      );
    }
    res.setHeader('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  });

  app.post('/api/webhooks/telnyx/call', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).json({ error: 'Invalid webhook secret.' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          call_control_id?: string;
          direction?: string;
          from?: string;
          to?: string;
          hangup_cause?: string;
          sip_hangup_cause?: string;
          hangup_source?: string;
        };
      };
    };
    const eventType = payload?.data?.event_type || '';
    const call = payload?.data?.payload;
    const callId = call?.call_control_id || '';
    if (callId) {
      pruneLiveCalls();
      if ((eventType === 'call.initiated' || eventType === 'call.ringing') && call?.direction === 'incoming') {
        const existing = liveCallStore.get(callId);
        if (!existing) {
          const wsId = await findWorkspaceIdByPhone(call.to || '');
          liveCallStore.set(callId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'inbound',
            fromPhone: call.from || 'Unknown caller',
            toPhone: call.to || '',
            workspaceId: wsId,
            pendingClipIds: [],
            initiatedAt: Date.now(),
            notFoundPollCount: 0,
            updatedAt: Date.now(),
          });
          broadcastIncomingCall(
            {
              id: callId,
              providerCallId: callId,
              fromPhone: call.from || 'Unknown caller',
              toPhone: call.to || '',
              provider: 'telnyx',
              receivedAt: new Date().toISOString(),
            },
            wsId,
          );
        }
      } else if (eventType === 'call.ringing') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'ringing';
          rec.notFoundPollCount = 0;
          rec.lastRawStatus = eventType;
          rec.updatedAt = Date.now();
        }
        broadcastCallStatus({ providerCallId: callId, status: 'ringing', rawStatus: eventType, provider: 'telnyx' }, rec?.workspaceId);
      } else if (eventType === 'call.answered') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'active';
          rec.notFoundPollCount = 0;
          rec.lastRawStatus = eventType;
          rec.updatedAt = Date.now();
          void persistCallStatusToDb(callId, 'active');
          if (process.env.TELNYX_API_KEY && !twilioLiveStreams.get(callId)?.bidirectional) {
            const baseUrl = getBaseUrl(req);
            const telnyxStreamToken = signMediaStreamToken(callId, 'telnyx');
            const telnyxStreamUrl = `${baseUrl.replace(/^http/i, 'ws')}/api/telnyx/media-stream?sig=${encodeURIComponent(signTelnyxStreamSecret())}&token=${encodeURIComponent(telnyxStreamToken)}`;
            void fetch(
              `https://api.telnyx.com/v2/calls/${encodeURIComponent(callId)}/actions/streaming_start`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  stream_url: telnyxStreamUrl,
                  stream_track: 'inbound_track',
                  stream_codec: 'PCMU',
                  stream_bidirectional_mode: 'rtp',
                  stream_bidirectional_codec: 'PCMU',
                  stream_bidirectional_sampling_rate: 8000,
                  stream_bidirectional_target_legs: 'self',
                }),
              },
            ).catch(() => {});
          }
          if (rec.pendingOpeningAudioUrl && process.env.TELNYX_API_KEY) {
            const openingUrl = rec.pendingOpeningAudioUrl;
            setTimeout(() => {
              const latestRec = liveCallStore.get(callId);
              if (
                latestRec?.pendingOpeningAudioUrl &&
                !twilioLiveStreams.get(callId)?.bidirectional &&
                process.env.TELNYX_API_KEY
              ) {
                latestRec.pendingOpeningAudioUrl = undefined;
                latestRec.pendingOpeningClipId = undefined;
                latestRec.pendingOpeningMetaToken = undefined;
                markOutboundEchoGuard(callId, 2200);
                void fetch(
                  `https://api.telnyx.com/v2/calls/${encodeURIComponent(callId)}/actions/playback_start`,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({ audio_url: openingUrl }),
                  },
                ).catch(() => {});
              }
            }, 550);
          }
        }
        broadcastCallStatus({ providerCallId: callId, status: 'active', rawStatus: eventType, provider: 'telnyx' }, rec?.workspaceId);
      } else if (eventType === 'call.hangup') {
        const hangupCause = call?.hangup_cause || '';
        const sipCause = call?.sip_hangup_cause || '';
        const hangupSource = call?.hangup_source || '';
        const rawHangupDetail =
          [hangupCause || eventType, sipCause ? `SIP ${sipCause}` : '', hangupSource ? `src:${hangupSource}` : '']
            .filter(Boolean)
            .join(' · ');
        const isFailureCause =
          Boolean(hangupCause) &&
          !['normal_clearing', 'originator_cancel', 'call_ended'].includes(hangupCause.toLowerCase());
        const terminalStatus: 'completed' | 'failed' = isFailureCause ? 'failed' : 'completed';
        console.info(`[Telnyx Hangup] call=${callId} cause=${hangupCause} sip=${sipCause} source=${hangupSource}`);
        const rec = liveCallStore.get(callId);
        if (rec) {
          clearPendingRetry(rec);
          rec.status = terminalStatus;
          rec.lastRawStatus = rawHangupDetail;
          if (sipCause || hangupCause) {
            rec.lastFailureDetail = rawHangupDetail;
          }
          rec.updatedAt = Date.now();
        }
        void persistCallStatusToDb(callId, terminalStatus);
        broadcastCallStatus(
          {
            providerCallId: callId,
            status: terminalStatus,
            rawStatus: rawHangupDetail,
            provider: 'telnyx',
          },
          rec?.workspaceId,
        );
      }
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/call', async (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, From, To } = params;
    const baseUrl = getBaseUrl(req);
    if (CallSid) {
      pruneLiveCalls();
      const wsId = await findWorkspaceIdByPhone(To || '');
      liveCallStore.set(CallSid, {
        status: 'ringing',
        provider: 'twilio',
        direction: 'inbound',
        fromPhone: From || 'Unknown caller',
        toPhone: To || '',
        workspaceId: wsId,
        pendingClipIds: [],
        initiatedAt: Date.now(),
        notFoundPollCount: 0,
        updatedAt: Date.now(),
      });
      broadcastIncomingCall(
        {
          id: CallSid,
          providerCallId: CallSid,
          fromPhone: From || 'Unknown caller',
          toPhone: To || '',
          provider: 'twilio',
          receivedAt: new Date().toISOString(),
        },
        wsId,
      );
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Redirect method="POST">${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(CallSid)}</Redirect></Response>`,
        );
      return;
    }
    res.status(200).type('text/xml').send('<Response><Hangup/></Response>');
  });

  app.all('/api/webhooks/twilio/call-status', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, CallStatus, ErrorCode, ErrorMessage, SipResponseCode, HangupCause, CallDuration } = params;
    if (CallSid && CallStatus) {
      const raw = CallStatus.toLowerCase();
      const mapped: CallStatusEvent['status'] =
        raw === 'in-progress' || raw === 'answered'
          ? 'active'
          : raw === 'completed'
            ? 'completed'
            : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
              ? 'failed'
              : 'ringing';
      const detail = [
        raw,
        SipResponseCode ? `SIP ${SipResponseCode}` : '',
        ErrorCode ? `Err ${ErrorCode}` : '',
        ErrorMessage || HangupCause || '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (mapped === 'failed' || mapped === 'completed') {
        console.info(`[Twilio Status] call=${CallSid} status=${raw} dur=${CallDuration || '0'} sip=${SipResponseCode || ''} err=${ErrorCode || ''} msg=${ErrorMessage || HangupCause || ''}`);
      }
      const rec = liveCallStore.get(CallSid);
      if (rec) {
        rec.notFoundPollCount = 0;
        if (mapped === 'completed' || mapped === 'failed') {
          clearPendingRetry(rec);
        }
        rec.status = mapped;
        rec.lastRawStatus = detail || raw;
        if (ErrorCode || ErrorMessage || SipResponseCode || HangupCause) {
          rec.lastFailureDetail = detail;
        }
        rec.updatedAt = Date.now();
      }
      const parsedDur = CallDuration ? Number(CallDuration) : undefined;
      void persistCallStatusToDb(CallSid, mapped, Number.isFinite(parsedDur) ? parsedDur : undefined);
      broadcastCallStatus({ providerCallId: CallSid, status: mapped, rawStatus: detail || raw, provider: 'twilio' }, rec?.workspaceId);
    }
    res.status(200).send('<Response></Response>');
  });

  app.all('/api/webhooks/signalwire/sms', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { From, To, Body, MessageSid } = params;
    if (From && Body) {
      const wsId = await persistInboundSmsToDb({
        fromPhone: From,
        toPhone: To || '',
        body: Body.slice(0, 1600),
        provider: 'signalwire',
        providerMessageId: MessageSid || '',
      });
      broadcastInboundSms(
        {
          id: crypto.randomBytes(8).toString('hex'),
          fromPhone: From,
          toPhone: To || '',
          body: Body.slice(0, 1600),
          provider: 'signalwire',
          providerMessageId: MessageSid || '',
          receivedAt: new Date().toISOString(),
        },
        wsId,
      );
    }
    res.setHeader('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  });

  app.all('/api/webhooks/signalwire/call', async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, From, To } = params;
    if (CallSid) {
      pruneLiveCalls();
      const wsId = await findWorkspaceIdByPhone(To || '');
      liveCallStore.set(CallSid, {
        status: 'ringing',
        provider: 'signalwire',
        direction: 'inbound',
        fromPhone: From || 'Unknown caller',
        toPhone: To || '',
        workspaceId: wsId,
        pendingClipIds: [],
        initiatedAt: Date.now(),
        notFoundPollCount: 0,
        updatedAt: Date.now(),
      });
      broadcastIncomingCall(
        {
          id: CallSid,
          providerCallId: CallSid,
          fromPhone: From || 'Unknown caller',
          toPhone: To || '',
          provider: 'signalwire',
          receivedAt: new Date().toISOString(),
        },
        wsId,
      );
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(CallSid)}?carrier=signalwire`)}</Redirect></Response>`,
        );
      return;
    }
    res.status(200).type('text/xml').send('<Response><Hangup/></Response>');
  });

  app.all('/api/webhooks/signalwire/call-status', (req, res) => {
    const baseUrl = getBaseUrl(req);
    const sigCheck = verifyCarrierWebhookSignature(req as AuthedWorkspaceRequest, 'signalwire', baseUrl);
    if (!sigCheck.ok) {
      res.status(401).send(sigCheck.reason || 'Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, CallStatus, ErrorCode, ErrorMessage, SipResponseCode, HangupCause, CallDuration } = params;
    if (CallSid && CallStatus) {
      const raw = CallStatus.toLowerCase();
      const mapped: CallStatusEvent['status'] =
        raw === 'in-progress' || raw === 'answered'
          ? 'active'
          : raw === 'completed'
            ? 'completed'
            : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
              ? 'failed'
              : 'ringing';
      const detail = [
        raw,
        SipResponseCode ? `SIP ${SipResponseCode}` : '',
        ErrorCode ? `Err ${ErrorCode}` : '',
        ErrorMessage || HangupCause || '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (mapped === 'failed' || mapped === 'completed') {
        console.info(`[SignalWire Status] call=${CallSid} status=${raw} dur=${CallDuration || '0'} sip=${SipResponseCode || ''} err=${ErrorCode || ''} msg=${ErrorMessage || HangupCause || ''}`);
      }
      const rec = liveCallStore.get(CallSid);
      if (rec) {
        rec.notFoundPollCount = 0;
        if (mapped === 'completed' || mapped === 'failed') {
          clearPendingRetry(rec);
        }
        rec.status = mapped;
        rec.lastRawStatus = detail || raw;
        if (ErrorCode || ErrorMessage || SipResponseCode || HangupCause) {
          rec.lastFailureDetail = detail;
        }
        rec.updatedAt = Date.now();
      }
      const parsedDur = CallDuration ? Number(CallDuration) : undefined;
      void persistCallStatusToDb(CallSid, mapped, Number.isFinite(parsedDur) ? parsedDur : undefined);
      broadcastCallStatus({ providerCallId: CallSid, status: mapped, rawStatus: detail || raw, provider: 'signalwire' }, rec?.workspaceId);
    }
    res.status(200).send('<Response></Response>');
  });

  app.post('/api/ai/draft', requireAuth, async (req, res) => {
    try {
      const { kind, context, ownerName } = req.body as {
        kind?: 'sms-reply' | 'call-script';
        context?: string;
        ownerName?: string;
      };
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
        return;
      }
      if (!context || typeof context !== 'string' || !context.trim()) {
        res.status(400).json({ error: 'Context is required.' });
        return;
      }
      const prompt =
        kind === 'sms-reply'
          ? `Write a short, friendly, natural SMS reply (under 240 characters, no hashtags or emojis) on behalf of ${ownerName || 'the business owner'}. Customer message or topic: ${context.slice(0, 800)}`
          : `Write a natural, spoken phone script (2-3 short sentences, conversational and clear for text-to-speech) for ${ownerName || 'the business owner'}'s cloned voice. Call goal: ${context.slice(0, 800)}`;

      let draftText = '';
      let lastDraftErr: unknown = null;
      for (const modelName of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const) {
        try {
          const resp = await withGeminiRetry(() =>
            ai.models.generateContent({
              model: modelName,
              contents: prompt,
            }),
          );
          draftText = (resp.text || '').trim();
          if (draftText) break;
        } catch (err) {
          lastDraftErr = err;
          if (!isTransientGeminiError(err)) throw err;
        }
      }
      if (!draftText && lastDraftErr) throw lastDraftErr;
      res.json({ draft: draftText });
    } catch (err) {
      console.error('AI draft error:', err);
      const formatted = formatFriendlyError(err, 'Draft generation failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number })?.status || 500;
    const message = err instanceof Error ? err.message : 'API request failed.';
    res.status(status).json({ error: message });
  });

  const setVadAssetHeaders = (res: Response, filePath: string) => {
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    } else if (filePath.endsWith('.mjs') || filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (filePath.endsWith('.onnx')) {
      res.setHeader('Content-Type', 'application/octet-stream');
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
  };
  const vadDirs = [
    path.resolve(__dirname, 'dist/vad'),
    path.resolve(__dirname, 'node_modules/@ricky0123/vad-web/dist'),
    path.resolve(__dirname, 'node_modules/onnxruntime-web/dist'),
  ];
  for (const dir of vadDirs) {
    if (fs.existsSync(dir)) {
      app.use('/vad', express.static(dir, { setHeaders: setVadAssetHeaders }));
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // Prevent Vite's dev client from opening a WebSocket to port 24678 behind Cloud Run proxy
    // while keeping CSS injection and React Refresh helpers intact.
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (typeof url !== 'string' || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const u = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (u.search ? '&' + u.search.slice(1) : '') + (u.hash || '');
}
export class ErrorOverlay {}
`);
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', 'http://localhost');
      if (
        reqUrl.pathname === '/api/twilio/media-stream' ||
        reqUrl.pathname === '/api/telnyx/media-stream' ||
        reqUrl.pathname === '/api/calls/live-ws'
      ) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
        return;
      }
      socket.destroy();
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, request) => {
    const reqUrl = new URL(request.url || '/', 'http://localhost');

    // 1a. Telnyx Media Streams Bidirectional WebSocket
    if (reqUrl.pathname === '/api/telnyx/media-stream') {
      const sig = reqUrl.searchParams.get('sig') || '';
      const streamToken = reqUrl.searchParams.get('token') || '';
      const tokenClaims = streamToken ? verifyMediaStreamToken(streamToken, 'telnyx') : null;
      if (!verifyTelnyxStreamSecret(sig) && !tokenClaims) {
        ws.close(1008, 'Unauthorized');
        return;
      }
      let currentCallControlId = '';
      let currentStreamId = '';
      let pendingCallerChunks: Buffer[] = [];
      let silentCallerStreak = 0;
      let callerFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushCallerAudio = () => {
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        if (pendingCallerChunks.length === 0 || !currentCallControlId) {
          pendingCallerChunks = [];
          return;
        }
        const merged =
          pendingCallerChunks.length === 1
            ? pendingCallerChunks[0]
            : Buffer.concat(pendingCallerChunks);
        pendingCallerChunks = [];
        if (shouldSuppressCallerReturn(currentCallControlId, merged)) {
          return;
        }
        const browserSession = browserLiveSessions.get(currentCallControlId);
        if (
          browserSession &&
          !browserSession.closed &&
          browserSession.ws.readyState === browserSession.ws.OPEN
        ) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'caller_audio',
              mulawBase64: merged.toString('base64'),
            }),
          );
        }
      };

      const telnyxPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      ws.on('message', async (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            event?: string;
            call_control_id?: string;
            stream_id?: string;
            start?: {
              call_control_id?: string;
              stream_id?: string;
            };
            media?: { payload?: string; track?: string };
            stop?: { call_control_id?: string };
          };

          if (msg.event === 'start' && msg.start) {
            currentCallControlId =
              msg.start.call_control_id || msg.call_control_id || currentCallControlId;
            currentStreamId = msg.start.stream_id || msg.stream_id || currentCallControlId;
            if (tokenClaims && currentCallControlId && tokenClaims.callSid !== currentCallControlId) {
              ws.close(1008, 'Unauthorized stream call mismatch');
              return;
            }
            if (currentCallControlId) {
              const prevStream = twilioLiveStreams.get(currentCallControlId);
              if (prevStream && prevStream.ws !== ws) {
                prevStream.pacer.stop();
              }
              const pacer = new TwilioStreamPacer(ws, currentStreamId, 'telnyx');
              twilioLiveStreams.set(currentCallControlId, {
                callSid: currentCallControlId,
                streamSid: currentStreamId,
                ws,
                pacer,
                bidirectional: true,
              });
              const rec = liveCallStore.get(currentCallControlId);
              if (rec) {
                rec.status = 'active';
                rec.twimlStarted = true;
                rec.pendingOpeningAudioUrl = undefined;
                rec.updatedAt = Date.now();
              }
              broadcastCallStatus({
                providerCallId: currentCallControlId,
                status: 'active',
                rawStatus: 'media-stream-started',
                provider: 'telnyx',
              });
              notifyTwilioLinked(currentCallControlId);
              notifyEngineNotice(currentCallControlId, '');

              const queuedRefs: PendingClipRef[] = [];
              if (rec?.pendingOpeningClipId) {
                queuedRefs.push({
                  clipId: rec.pendingOpeningClipId,
                  metaToken: rec.pendingOpeningMetaToken,
                });
                rec.pendingOpeningClipId = undefined;
                rec.pendingOpeningMetaToken = undefined;
              }
              if (rec?.pendingClipIds?.length) {
                while (rec.pendingClipIds.length > 0) {
                  const next = shiftPendingClip(rec);
                  if (next && !queuedRefs.some((q) => q.clipId === next.clipId)) {
                    queuedRefs.push(next);
                  }
                }
              }
              for (const item of queuedRefs) {
                let clip = clipStore.get(item.clipId);
                if (!clip && item.metaToken) {
                  const meta = verifySignedClipMeta(item.metaToken);
                  if (meta) {
                    try {
                      const regenerated = await synthesizeVoiceClip({
                        text: meta.text,
                        voiceProvider: meta.voiceProvider,
                        voiceId: meta.voiceId,
                        stylePrompt: meta.stylePrompt,
                        baseVoiceName: meta.baseVoiceName,
                      });
                      clip = {
                        buffer: regenerated.buffer,
                        mimeType: regenerated.mimeType,
                        mulawBuffer: regenerated.mulawBuffer,
                        createdAt: Date.now(),
                      };
                      clipStore.set(item.clipId, clip);
                    } catch {
                      // skip failed hydration
                    }
                  }
                }
                if (clip && ws.readyState === ws.OPEN) {
                  const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                  pacer.enqueue(mulaw);
                  pacer.flushTail();
                  markOutboundEchoGuard(currentCallControlId, 220);
                }
              }
            }
          } else if (
            msg.event === 'media' &&
            msg.media?.payload &&
            currentCallControlId
          ) {
            const track = (msg.media.track || (msg as { track?: string }).track || '').toLowerCase();
            if (track && track !== 'inbound' && track !== 'inbound_track') {
              return;
            }
            const rawMulaw = Buffer.from(msg.media.payload, 'base64');
            if (shouldSuppressCallerReturn(currentCallControlId, rawMulaw)) {
              pendingCallerChunks = [];
              if (callerFlushTimer) {
                clearTimeout(callerFlushTimer);
                callerFlushTimer = null;
              }
              return;
            }
            if (rawMulaw.length > 0) {
              if (isMulawBufferSilent(rawMulaw)) {
                silentCallerStreak += 1;
                if (silentCallerStreak === 1 && pendingCallerChunks.length > 0) {
                  // Bridge single 20ms soft syllable dips cleanly so caller speech never breaks
                  pendingCallerChunks.push(rawMulaw);
                  flushCallerAudio();
                } else if (pendingCallerChunks.length > 0) {
                  flushCallerAudio();
                }
              } else {
                silentCallerStreak = 0;
                pendingCallerChunks.push(rawMulaw);
                if (pendingCallerChunks.length >= 2) {
                  flushCallerAudio();
                } else if (!callerFlushTimer) {
                  callerFlushTimer = setTimeout(flushCallerAudio, 24);
                }
              }
            }
          } else if (msg.event === 'stop') {
            flushCallerAudio();
            const active = currentCallControlId
              ? twilioLiveStreams.get(currentCallControlId)
              : undefined;
            if (active && active.ws === ws) {
              active.pacer.stop();
              twilioLiveStreams.delete(currentCallControlId);
            }
          }
        } catch {
          // ignore malformed Telnyx stream frames
        }
      });

      ws.on('close', () => {
        clearInterval(telnyxPingTimer);
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        pendingCallerChunks = [];
        const active = currentCallControlId
          ? twilioLiveStreams.get(currentCallControlId)
          : undefined;
        if (active && active.ws === ws) {
          active.pacer.stop();
          twilioLiveStreams.delete(currentCallControlId);
        }
      });
      return;
    }

    // 1b. Twilio / SignalWire Media Streams Bidirectional WebSocket
    if (reqUrl.pathname === '/api/twilio/media-stream') {
      const queryToken = reqUrl.searchParams.get('token') || '';
      const queryTokenClaims = queryToken ? verifyMediaStreamToken(queryToken, 'twilio') : null;
      if (queryToken && !queryTokenClaims) {
        ws.close(1008, 'Unauthorized stream token');
        return;
      }
      let streamAuthorized = Boolean(queryTokenClaims);
      let currentCallSid = '';
      let currentStreamSid = '';
      let pendingCallerChunks: Buffer[] = [];
      let silentCallerStreak = 0;
      let callerFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushCallerAudio = () => {
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        if (pendingCallerChunks.length === 0 || !currentCallSid) {
          pendingCallerChunks = [];
          return;
        }
        const merged =
          pendingCallerChunks.length === 1
            ? pendingCallerChunks[0]
            : Buffer.concat(pendingCallerChunks);
        pendingCallerChunks = [];
        if (shouldSuppressCallerReturn(currentCallSid, merged)) {
          return;
        }
        const browserSession = browserLiveSessions.get(currentCallSid);
        if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'caller_audio',
              mulawBase64: merged.toString('base64'),
            }),
          );
        }
      };

      const twilioPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      ws.on('message', async (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            event?: string;
            streamSid?: string;
            callSid?: string;
            start?: {
              streamSid?: string;
              callSid?: string;
              customParameters?: Record<string, string>;
            };
            media?: { payload?: string; track?: string };
          };

          if (msg.event === 'start' && msg.start) {
            currentStreamSid = msg.start.streamSid || msg.streamSid || '';
            currentCallSid =
              msg.start.customParameters?.callSid ||
              msg.start.callSid ||
              msg.callSid ||
              '';
            const paramToken = msg.start.customParameters?.streamToken || '';
            const tokenClaims =
              queryTokenClaims || (paramToken ? verifyMediaStreamToken(paramToken, 'twilio') : null);
            if (!tokenClaims) {
              ws.close(1008, 'Unauthorized media stream');
              return;
            }
            if (currentCallSid && tokenClaims.callSid && tokenClaims.callSid !== currentCallSid) {
              ws.close(1008, 'Media stream call mismatch');
              return;
            }
            streamAuthorized = true;

            const openingClipId = msg.start.customParameters?.openingClipId || '';
            const openingMetaToken = msg.start.customParameters?.openingMetaToken || '';
            const bidirectional =
              msg.start.customParameters?.streamMode !== 'unidirectional' &&
              Boolean(currentStreamSid);
            const paramCarrier = msg.start.customParameters?.carrier;

            if (currentCallSid) {
              const prevTwilioStream = twilioLiveStreams.get(currentCallSid);
              if (prevTwilioStream && prevTwilioStream.ws !== ws) {
                prevTwilioStream.pacer.stop();
              }
              const pacer = new TwilioStreamPacer(ws, currentStreamSid);
              twilioLiveStreams.set(currentCallSid, {
                callSid: currentCallSid,
                streamSid: currentStreamSid,
                ws,
                pacer,
                openingClipId,
                bidirectional,
              });
              const rec = liveCallStore.get(currentCallSid);
              if (rec) {
                rec.status = 'active';
                rec.twimlStarted = true;
                rec.updatedAt = Date.now();
              }
              const streamCarrier: 'twilio' | 'signalwire' =
                paramCarrier === 'signalwire' || rec?.provider === 'signalwire'
                  ? 'signalwire'
                  : 'twilio';
              broadcastCallStatus({
                providerCallId: currentCallSid,
                status: 'active',
                rawStatus: 'media-stream-started',
                provider: streamCarrier,
              });

              const browserSession = browserLiveSessions.get(currentCallSid);
              if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
                browserSession.ws.send(
                  JSON.stringify({ type: 'twilio_stream_status', connected: true }),
                );
              }
              notifyEngineNotice(currentCallSid, '');

              if (bidirectional) {
                const queuedRefs: PendingClipRef[] = [];
                if (openingClipId) {
                  queuedRefs.push({ clipId: openingClipId, metaToken: openingMetaToken || undefined });
                }
                if (rec?.pendingClipIds?.length) {
                  while (rec.pendingClipIds.length > 0) {
                    const next = shiftPendingClip(rec);
                    if (next && !queuedRefs.some((q) => q.clipId === next.clipId)) {
                      queuedRefs.push(next);
                    }
                  }
                }
                for (const item of queuedRefs) {
                  let clip = clipStore.get(item.clipId);
                  if (!clip && item.metaToken) {
                    const meta = verifySignedClipMeta(item.metaToken);
                    if (meta) {
                      try {
                        const regenerated = await synthesizeVoiceClip({
                          text: meta.text,
                          voiceProvider: meta.voiceProvider,
                          voiceId: meta.voiceId,
                          stylePrompt: meta.stylePrompt,
                          baseVoiceName: meta.baseVoiceName,
                        });
                        clip = {
                          buffer: regenerated.buffer,
                          mimeType: regenerated.mimeType,
                          mulawBuffer: regenerated.mulawBuffer,
                          createdAt: Date.now(),
                        };
                        clipStore.set(item.clipId, clip);
                      } catch {
                        // skip failed hydration
                      }
                    }
                  }
                  if (clip && ws.readyState === ws.OPEN) {
                    const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                    pacer.enqueue(mulaw);
                    pacer.flushTail();
                    markOutboundEchoGuard(currentCallSid, 220);
                  }
                }
              }
            }
          } else if (msg.event === 'media' && msg.media?.payload && currentCallSid) {
            if (!streamAuthorized) {
              ws.close(1008, 'Unauthorized media stream');
              return;
            }
            const track = (msg.media.track || (msg as { track?: string }).track || '').toLowerCase();
            if (track && track !== 'inbound' && track !== 'inbound_track') {
              return;
            }
            const rawMulaw = Buffer.from(msg.media.payload, 'base64');
            if (shouldSuppressCallerReturn(currentCallSid, rawMulaw)) {
              pendingCallerChunks = [];
              if (callerFlushTimer) {
                clearTimeout(callerFlushTimer);
                callerFlushTimer = null;
              }
              return;
            }
            if (rawMulaw.length > 0) {
              if (isMulawBufferSilent(rawMulaw)) {
                silentCallerStreak += 1;
                if (silentCallerStreak === 1 && pendingCallerChunks.length > 0) {
                  // Bridge single 20ms soft syllable dips cleanly so caller speech never breaks
                  pendingCallerChunks.push(rawMulaw);
                  flushCallerAudio();
                } else if (pendingCallerChunks.length > 0) {
                  flushCallerAudio();
                }
              } else {
                silentCallerStreak = 0;
                pendingCallerChunks.push(rawMulaw);
                if (pendingCallerChunks.length >= 2) {
                  flushCallerAudio();
                } else if (!callerFlushTimer) {
                  callerFlushTimer = setTimeout(flushCallerAudio, 24);
                }
              }
            }
          } else if (msg.event === 'stop') {
            flushCallerAudio();
            const active = currentCallSid ? twilioLiveStreams.get(currentCallSid) : undefined;
            if (active && active.ws === ws) {
              active.pacer.stop();
              twilioLiveStreams.delete(currentCallSid);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        clearInterval(twilioPingTimer);
        if (callerFlushTimer) {
          clearTimeout(callerFlushTimer);
          callerFlushTimer = null;
        }
        pendingCallerChunks = [];
        const active = currentCallSid ? twilioLiveStreams.get(currentCallSid) : undefined;
        if (active && active.ws === ws) {
          active.pacer.stop();
          twilioLiveStreams.delete(currentCallSid);
        }
      });
      return;
    }

    // 2. Browser Live Voice WebSocket (Streaming STT->TTS, Direct S2S, Seed-VC fail-closed)
    if (reqUrl.pathname === '/api/calls/live-ws') {
      const authHeader = request.headers.authorization;
      const bearerToken =
        authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const token = (reqUrl.searchParams.get('token') || bearerToken || '').trim();
      const user = await verifySupabaseToken(token);
      if (!user) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Valid Supabase session required.' }));
          ws.close(1008, 'Unauthorized');
        }
        return;
      }

      const { member, workspace } = await runWithSupabaseAccessToken(token, () =>
        loadUserWorkspaceContext(user.uid),
      );
      if (!member || !workspace || !member.active || !workspace.approved || workspace.approval_status !== 'approved') {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              message:
                'Active workspace membership and approved workspace status are required before live calling.',
            }),
          );
          ws.close(1008, 'Workspace not approved');
        }
        return;
      }

      const callSid = reqUrl.searchParams.get('callSid') || 'local';
      const memRec = liveCallStore.get(callSid);
      if (callSid !== 'local' && !callSid.startsWith('sim_')) {
        const ownsCall = await runWithSupabaseAccessToken(token, () =>
          verifyUserOwnsCall({
            userId: user.uid,
            workspaceId: workspace.id,
            providerCallId: callSid,
            inMemoryOwnerId: memRec?.ownerUserId,
          }),
        );
        if (!ownsCall) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'error', message: 'Forbidden: you do not own this call.' }));
            ws.close(1008, 'Forbidden');
          }
          return;
        }
      }

      const baseUrl = getBaseUrl(request);
      const reqEngine = reqUrl.searchParams.get('engine');
      const initialEngine: BrowserLiveSession['engine'] =
        reqEngine === 'rvc-stream'
          ? 'rvc-stream'
          : reqEngine === 'speech-to-speech'
            ? 'speech-to-speech'
            : 'streaming-stt-tts';
      const status = getProviderStatus();

      const sessionObj: BrowserLiveSession = {
        callSid,
        baseUrl,
        ws,
        engine: initialEngine,
        voiceProvider: reqUrl.searchParams.get('voiceProvider') || status.activeVoiceProvider,
        voiceId: reqUrl.searchParams.get('voiceId') || '',
        stylePrompt: '',
        baseVoiceName: reqUrl.searchParams.get('baseVoiceName') || 'Charon',
        mode: reqUrl.searchParams.get('mode') === 'pstn' ? 'pstn' : 'local-preview',
        monitorSelf: reqUrl.searchParams.get('mode') !== 'pstn',
        echoGuardEnabled: reqUrl.searchParams.get('mode') === 'pstn',
        userMicSpeaking: false,
        lastMicAudioAt: 0,
        outboundEchoGuardUntil: 0,
        ttsInFlightCount: 0,
        geminiSession: null,
        connectingGeneration: null,
        sttGeneration: 0,
        pendingPcmQueue: [],
        pendingRawPcmChunks: [],
        pendingRawPcmBytes: 0,
        pendingTextBuffer: '',
        latestInterimText: '',
        turnSpokenNorm: '',
        turnSpokenLocked: false,
        turnAudioSent: false,
        seenTurnCompleteSinceAudio: false,
        pendingTurnReset: false,
        turnEndedAt: 0,
        fallbackTranscribing: false,
        dgWs: null,
        dgConnecting: false,
        dgReady: false,
        dgDisabled: false,
        dgTier: 'flux',
        dgModelIndex: 0,
        dgFluxTurnActive: false,
        dgFluxTurnIndex: null,
        dgSpokenTurnIndices: new Set<number>(),
        dgEagerWarmSent: false,
        dgReconnectAttempts: 0,
        dgReconnectTimer: null,
        dgFatalError: false,
        dgTurnConsumedNorm: '',
        dgTurnLastTranscript: '',
        dgPendingPcmQueue: [],
        dgFinalBuffer: '',
        dgFinalizePending: false,
        dgAudioSinceFlush: false,
        dgWaitSpokenWords: [],
        dgWaitSpokenAt: 0,
        lastDeepgramSpokenNorm: '',
        lastDeepgramSpokenAt: 0,
        dgKeepAliveTimer: null,
        dgFlushTimer: null,
        dgFinalWaitTimer: null,
        dgKeyterms: [],
        dgLanguage:
          (reqUrl.searchParams.get('sttLanguage') || process.env.DEEPGRAM_LANGUAGE || 'en-US')
            .trim()
            .slice(0, 16) || 'en-US',
        cartesiaBridge:
          process.env.CARTESIA_API_KEY ? createCartesiaLiveBridge() : null,
        elevenLabsBridge:
          process.env.ELEVENLABS_API_KEY ? createElevenLabsLiveBridge() : null,
        deepgramAuraBridge:
          getDeepgramApiKey() ? createDeepgramAuraLiveBridge() : null,
        rvcWs: null,
        rvcConnecting: false,
        rvcReady: false,
        rvcWorkerReady: false,
        rvcConversionFailed: false,
        rvcWatchdogTimer: null,
        rvcInitWatchdogTimer: null,
        rvcReconnectAttempts: 0,
        rvcReconnectTimer: null,
        rvcPitchShift: Number.parseInt(process.env.SEED_VC_PITCH_SHIFT || '0', 10) || 0,
        rvcF0Condition: (process.env.SEED_VC_F0_CONDITION || 'false').toLowerCase() === 'true',
        rvcPendingChunks: [],
        rvcActiveBurst: false,
        rvcBurstTimer: null,
        rvcReferenceAudioUrl: undefined,
        workspaceId: workspace.id,
        ownerUserId: user.uid,
        ttsChain: Promise.resolve(),
        synthesisEpoch: 0,
        activeTtsAbort: null,
        flushTimer: null,
        finalWaitTimer: null,
        turnResetTimer: null,
        sentNotice: false,
        closed: false,
      };
      if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
        sessionObj.cartesiaBridge.warmUp();
      } else if (
        sessionObj.voiceProvider === 'elevenlabs' &&
        sessionObj.voiceId &&
        sessionObj.elevenLabsBridge
      ) {
        sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
      } else if (
        sessionObj.deepgramAuraBridge &&
        (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)
      ) {
        sessionObj.deepgramAuraBridge.warmUp(mapBaseVoiceToDeepgramAura(sessionObj.baseVoiceName).primary);
      }
      const browserPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      const prevSession = browserLiveSessions.get(callSid);
      if (prevSession && prevSession.ws !== ws) {
        prevSession.closed = true;
        prevSession.synthesisEpoch += 1;
        prevSession.activeTtsAbort?.abort();
        prevSession.activeTtsAbort = null;
        prevSession.cartesiaBridge?.close();
        prevSession.elevenLabsBridge?.close();
        prevSession.deepgramAuraBridge?.close();
        if (prevSession.flushTimer) clearTimeout(prevSession.flushTimer);
        if (prevSession.finalWaitTimer) clearTimeout(prevSession.finalWaitTimer);
        if (prevSession.turnResetTimer) clearTimeout(prevSession.turnResetTimer);
        if (prevSession.dgKeepAliveTimer) clearInterval(prevSession.dgKeepAliveTimer);
        if (prevSession.dgFlushTimer) clearTimeout(prevSession.dgFlushTimer);
        if (prevSession.dgFinalWaitTimer) clearTimeout(prevSession.dgFinalWaitTimer);
        if (prevSession.rvcBurstTimer) clearTimeout(prevSession.rvcBurstTimer);
        if (prevSession.rvcWatchdogTimer) clearTimeout(prevSession.rvcWatchdogTimer);
        try {
          prevSession.geminiSession?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.dgWs?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.rvcWs?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.ws.close();
        } catch {
          // ignore
        }
      }
      browserLiveSessions.set(callSid, sessionObj);

      const safeSend = (payload: Record<string, unknown>) => {
        if (!sessionObj.closed && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      };

      const clearRawPcmBuffer = () => {
        sessionObj.pendingRawPcmChunks = [];
        sessionObj.pendingRawPcmBytes = 0;
      };

      const flushTranscriptToVoice = async (
        forcedText?: string,
        opts?: { continueTurn?: boolean },
      ) => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        if (sessionObj.finalWaitTimer) {
          clearTimeout(sessionObj.finalWaitTimer);
          sessionObj.finalWaitTimer = null;
        }
        if (!forcedText && sessionObj.turnSpokenLocked) {
          sessionObj.pendingTextBuffer = '';
          sessionObj.latestInterimText = '';
          clearRawPcmBuffer();
          safeSend({ type: 'interim_transcript', text: '' });
          return;
        }
        const rawCandidate = (forcedText ?? (sessionObj.pendingTextBuffer || sessionObj.latestInterimText)).trim();
        if (!forcedText) {
          sessionObj.pendingTextBuffer = '';
          sessionObj.latestInterimText = '';
        }
        let phrase = forcedText ? rawCandidate : sanitizeTranscriptPhrase(rawCandidate);

        // Only run batch PCM fallback when Gemini Live STT is NOT connected or connecting,
        // preventing Live STT and fallback from racing and speaking the same phrase twice.
        if (
          !phrase &&
          !forcedText &&
          !sessionObj.geminiSession &&
          sessionObj.connectingGeneration === null &&
          !sessionObj.fallbackTranscribing &&
          sessionObj.pendingRawPcmBytes >= 16_000 &&
          process.env.GEMINI_API_KEY
        ) {
          const rawPcm = Buffer.concat(sessionObj.pendingRawPcmChunks);
          clearRawPcmBuffer();
          if (computePcm16Rms(rawPcm) >= 0.018) {
            sessionObj.fallbackTranscribing = true;
            const wavBuf = pcm16BufferToWav(rawPcm, 16000, 1);
            try {
              phrase = sanitizeTranscriptPhrase(
                (await transcribeAudioWithFallback('audio/wav', wavBuf.toString('base64'))).trim(),
              );
            } catch {
              // ignore fallback failure
            } finally {
              sessionObj.fallbackTranscribing = false;
            }
          }
        } else {
          clearRawPcmBuffer();
        }

        if (!phrase) {
          if (!opts?.continueTurn) {
            sessionObj.cartesiaBridge?.finishActiveContext();
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }

        if (!forcedText) {
          if (sessionObj.turnSpokenNorm) {
            const stripped = stripLeadingSpokenPrefix(phrase, sessionObj.turnSpokenNorm);
            if (!stripped) {
              if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                sessionObj.turnSpokenLocked = true;
              }
              safeSend({ type: 'interim_transcript', text: '' });
              return;
            }
            phrase = sanitizeTranscriptPhrase(stripped);
            if (!phrase) {
              if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                sessionObj.turnSpokenLocked = true;
              }
              safeSend({ type: 'interim_transcript', text: '' });
              return;
            }
          }
          const norm = normalizeTranscriptWords(phrase);
          if (!norm) {
            safeSend({ type: 'interim_transcript', text: '' });
            return;
          }
          sessionObj.turnSpokenNorm = normalizeTranscriptWords(
            sessionObj.turnSpokenNorm ? `${sessionObj.turnSpokenNorm} ${norm}` : norm,
          );
          if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
            sessionObj.turnSpokenLocked = true;
          }
        }

        safeSend({ type: 'synthesizing', text: phrase });
        sessionObj.ttsInFlightCount += 1;
        const myEpoch = sessionObj.synthesisEpoch;
        const continueTurn = Boolean(opts?.continueTurn);
        const runSynthesis = async () => {
          if (sessionObj.closed || myEpoch !== sessionObj.synthesisEpoch) return;
          const abortCtrl = new AbortController();
          sessionObj.activeTtsAbort = abortCtrl;
          try {
            const result = await streamTextToCallAndBrowser({
              text: phrase,
              voiceProvider: sessionObj.voiceProvider,
              voiceId: sessionObj.voiceId,
              stylePrompt: sessionObj.stylePrompt,
              baseVoiceName: sessionObj.baseVoiceName,
              callSid: sessionObj.callSid,
              baseUrl: sessionObj.baseUrl,
              browserWs: ws,
              sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
              signal: abortCtrl.signal,
              continueTurn,
              cartesiaBridge: sessionObj.cartesiaBridge,
              elevenLabsBridge: sessionObj.elevenLabsBridge,
              deepgramAuraBridge: sessionObj.deepgramAuraBridge,
            });
            const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
            if (result.aborted || abortCtrl.signal.aborted || myEpoch !== sessionObj.synthesisEpoch) {
              safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              return;
            }
            if (sessionObj.mode === 'pstn') {
              markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
            }
            safeSend({
              type: 'spoken',
              text: phrase,
              provider: result.provider,
              estimatedCostCents: result.estimatedCostCents,
              audioDurationMs: result.audioDurationMs,
              pacerRemainingMs,
            });
          } catch (err) {
            if (abortCtrl.signal.aborted || sessionObj.closed || myEpoch !== sessionObj.synthesisEpoch) {
              safeSend({ type: 'spoken', text: '', aborted: true, pacerRemainingMs: 0 });
              return;
            }
            const formatted = formatFriendlyError(err, 'Live cloned voice synthesis failed.');
            safeSend({ type: 'error', message: formatted.message });
          } finally {
            sessionObj.ttsInFlightCount = Math.max(0, sessionObj.ttsInFlightCount - 1);
            if (sessionObj.activeTtsAbort === abortCtrl) {
              sessionObj.activeTtsAbort = null;
            }
          }
        };
        const queuedRun = sessionObj.ttsChain.then(runSynthesis, runSynthesis);
        sessionObj.ttsChain = queuedRun.catch(() => {});
        await queuedRun;
      };

      const closeGeminiLiveStt = (clearPendingAudio = true) => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        if (sessionObj.finalWaitTimer) {
          clearTimeout(sessionObj.finalWaitTimer);
          sessionObj.finalWaitTimer = null;
        }
        if (sessionObj.turnResetTimer) {
          clearTimeout(sessionObj.turnResetTimer);
          sessionObj.turnResetTimer = null;
        }
        sessionObj.sttGeneration += 1;
        sessionObj.connectingGeneration = null;
        sessionObj.pendingTextBuffer = '';
        sessionObj.latestInterimText = '';
        sessionObj.turnSpokenNorm = '';
        sessionObj.turnSpokenLocked = false;
        sessionObj.turnAudioSent = false;
        sessionObj.seenTurnCompleteSinceAudio = false;
        sessionObj.pendingTurnReset = false;
        sessionObj.turnEndedAt = 0;
        if (clearPendingAudio) {
          sessionObj.pendingPcmQueue = [];
        }
        clearRawPcmBuffer();
        if (sessionObj.geminiSession) {
          try {
            sessionObj.geminiSession.close();
          } catch {
            // ignore
          }
          sessionObj.geminiSession = null;
        }
      };

      const rotateGeminiLiveStt = () => {
        if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') return;
        closeGeminiLiveStt(false);
        void ensureGeminiLiveStt();
      };

      const ensureGeminiLiveStt = async () => {
        if (
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.geminiSession ||
          sessionObj.connectingGeneration === sessionObj.sttGeneration ||
          !process.env.GEMINI_API_KEY
        ) {
          return;
        }
        const myGen = sessionObj.sttGeneration;
        sessionObj.connectingGeneration = myGen;
        try {
          const gSession = await liveAi.live.connect({
            model: 'gemini-3.5-transcribe-live',
            config: {
              responseModalities: [Modality.TEXT],
              inputAudioTranscription: {},
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (
                  sessionObj.closed ||
                  sessionObj.engine !== 'streaming-stt-tts' ||
                  myGen !== sessionObj.sttGeneration
                ) {
                  return;
                }
                const content = message.serverContent;
                if (!sessionObj.turnSpokenLocked && content?.interimInputTranscription?.text) {
                  let cleanInterim = sanitizeTranscriptPhrase(content.interimInputTranscription.text);
                  if (cleanInterim && sessionObj.turnSpokenNorm) {
                    cleanInterim = sanitizeTranscriptPhrase(
                      stripLeadingSpokenPrefix(cleanInterim, sessionObj.turnSpokenNorm),
                    );
                  }
                  if (cleanInterim) {
                    sessionObj.latestInterimText = cleanInterim;
                    safeSend({
                      type: 'interim_transcript',
                      text: sessionObj.latestInterimText,
                    });
                  } else {
                    sessionObj.latestInterimText = '';
                    if (!sessionObj.pendingTextBuffer) {
                      safeSend({ type: 'interim_transcript', text: '' });
                    }
                  }
                }
                if (!sessionObj.turnSpokenLocked && content?.inputTranscription?.text) {
                  let chunk = sanitizeTranscriptPhrase(content.inputTranscription.text);
                  if (chunk && sessionObj.turnSpokenNorm) {
                    chunk = sanitizeTranscriptPhrase(
                      stripLeadingSpokenPrefix(chunk, sessionObj.turnSpokenNorm),
                    );
                  }
                  if (chunk) {
                    sessionObj.latestInterimText = '';
                    sessionObj.pendingTextBuffer = mergeTranscriptChunk(
                      sessionObj.pendingTextBuffer,
                      chunk,
                    );
                    safeSend({ type: 'interim_transcript', text: sessionObj.pendingTextBuffer });
                    if (sessionObj.finalWaitTimer) {
                      clearTimeout(sessionObj.finalWaitTimer);
                      sessionObj.finalWaitTimer = null;
                    }
                    if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                    const buf = sessionObj.pendingTextBuffer;
                    const endsWithSentence = /[.!?]$/.test(buf);
                    const longClauseBoundary = buf.length >= 65 && /[,;:—]$/.test(buf);
                    const longBreathSplit = buf.length >= 120;
                    const delayMs = sessionObj.pendingTurnReset
                      ? 30
                      : endsWithSentence
                        ? 40
                        : longClauseBoundary || longBreathSplit
                          ? 65
                          : 320;
                    sessionObj.flushTimer = setTimeout(() => {
                      void flushTranscriptToVoice();
                    }, delayMs);
                  } else {
                    sessionObj.latestInterimText = '';
                  }
                }
                const vaType =
                  (message.voiceActivity as { type?: string; voiceActivityType?: string } | undefined)?.type ||
                  (message.voiceActivity as { voiceActivityType?: string } | undefined)?.voiceActivityType;
                const turnFinished = Boolean(content?.generationComplete || content?.turnComplete);
                if (turnFinished) {
                  sessionObj.seenTurnCompleteSinceAudio = true;
                }
                if (
                  !sessionObj.turnSpokenLocked &&
                  (vaType === 'ACTIVITY_END' || turnFinished) &&
                  (sessionObj.pendingTextBuffer.trim() || sessionObj.latestInterimText.trim())
                ) {
                  if (turnFinished && sessionObj.pendingTurnReset) {
                    void flushTranscriptToVoice();
                    rotateGeminiLiveStt();
                    return;
                  }
                  if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                  sessionObj.flushTimer = setTimeout(() => {
                    void flushTranscriptToVoice();
                  }, 20);
                }
                if (turnFinished && sessionObj.pendingTurnReset) {
                  rotateGeminiLiveStt();
                }
              },
              onerror: (err) => {
                console.warn('Gemini Live STT error:', err);
                if (myGen === sessionObj.sttGeneration) {
                  sessionObj.geminiSession = null;
                }
              },
              onclose: () => {
                if (myGen === sessionObj.sttGeneration) {
                  sessionObj.geminiSession = null;
                }
              },
            },
          });
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'streaming-stt-tts' ||
            myGen !== sessionObj.sttGeneration
          ) {
            try {
              gSession.close();
            } catch {
              // ignore
            }
          } else {
            sessionObj.geminiSession = gSession;
            // Flush any audio buffered while Live STT handshake was connecting
            while (sessionObj.pendingPcmQueue.length > 0) {
              const queued = sessionObj.pendingPcmQueue.shift();
              if (queued) {
                sessionObj.turnAudioSent = true;
                sessionObj.seenTurnCompleteSinceAudio = false;
                gSession.sendRealtimeInput({
                  audio: { data: queued, mimeType: 'audio/pcm;rate=16000' },
                });
              }
            }
            safeSend({ type: 'stt_ready', engine: sessionObj.engine });
          }
        } catch (err) {
          console.warn('Could not open gemini-3.5-transcribe-live session:', err);
          if (myGen === sessionObj.sttGeneration) {
            safeSend({
              type: 'stt_fallback',
              message: 'Using low-latency phrase streaming fallback.',
            });
          }
        } finally {
          if (sessionObj.connectingGeneration === myGen) {
            sessionObj.connectingGeneration = null;
          }
        }
      };

      const closeDeepgramLiveStt = () => {
        if (sessionObj.dgReconnectTimer) {
          clearTimeout(sessionObj.dgReconnectTimer);
          sessionObj.dgReconnectTimer = null;
        }
        if (sessionObj.dgKeepAliveTimer) {
          clearInterval(sessionObj.dgKeepAliveTimer);
          sessionObj.dgKeepAliveTimer = null;
        }
        if (sessionObj.dgFlushTimer) {
          clearTimeout(sessionObj.dgFlushTimer);
          sessionObj.dgFlushTimer = null;
        }
        if (sessionObj.dgFinalWaitTimer) {
          clearTimeout(sessionObj.dgFinalWaitTimer);
          sessionObj.dgFinalWaitTimer = null;
        }
        const closingTier = sessionObj.dgTier;
        sessionObj.dgConnecting = false;
        sessionObj.dgReady = false;
        sessionObj.dgFluxTurnActive = false;
        sessionObj.dgFluxTurnIndex = null;
        sessionObj.dgEagerWarmSent = false;
        sessionObj.dgPendingPcmQueue = [];
        sessionObj.dgFinalBuffer = '';
        sessionObj.dgTurnConsumedNorm = '';
        sessionObj.dgTurnLastTranscript = '';
        sessionObj.dgFinalizePending = false;
        sessionObj.dgAudioSinceFlush = false;
        sessionObj.dgWaitSpokenWords = [];
        sessionObj.dgWaitSpokenAt = 0;
        sessionObj.latestInterimText = '';
        if (sessionObj.dgWs) {
          const oldDg = sessionObj.dgWs;
          sessionObj.dgWs = null;
          try {
            if (closingTier !== 'flux' && oldDg.readyState === WebSocket.OPEN) {
              oldDg.send(JSON.stringify({ type: 'CloseStream' }));
            }
            oldDg.close();
          } catch {
            // ignore
          }
        }
      };

      const markFluxTurnSpoken = (turnIndex: number | null) => {
        if (typeof turnIndex !== 'number') return;
        sessionObj.dgSpokenTurnIndices.add(turnIndex);
        if (sessionObj.dgSpokenTurnIndices.size > 50) {
          const oldest = sessionObj.dgSpokenTurnIndices.values().next().value;
          if (typeof oldest === 'number') sessionObj.dgSpokenTurnIndices.delete(oldest);
        }
      };

      const warmActiveTtsBridge = () => {
        if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
          sessionObj.cartesiaBridge.warmUp();
        } else if (
          sessionObj.voiceProvider === 'elevenlabs' &&
          sessionObj.voiceId &&
          sessionObj.elevenLabsBridge
        ) {
          sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
        } else if (
          sessionObj.deepgramAuraBridge &&
          (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)
        ) {
          sessionObj.deepgramAuraBridge.warmUp(mapBaseVoiceToDeepgramAura(sessionObj.baseVoiceName).primary);
        }
      };

      const flushDeepgramBuffer = (continueTurn = false) => {
        if (sessionObj.dgFlushTimer) {
          clearTimeout(sessionObj.dgFlushTimer);
          sessionObj.dgFlushTimer = null;
        }
        if (sessionObj.dgFinalWaitTimer) {
          clearTimeout(sessionObj.dgFinalWaitTimer);
          sessionObj.dgFinalWaitTimer = null;
        }
        sessionObj.dgFinalizePending = false;
        sessionObj.dgAudioSinceFlush = false;
        const phraseToSpeak = sessionObj.dgFinalBuffer.trim();
        sessionObj.dgFinalBuffer = '';
        if (!continueTurn) {
          sessionObj.latestInterimText = '';
          sessionObj.dgEagerWarmSent = false;
          markFluxTurnSpoken(sessionObj.dgFluxTurnIndex);
        }
        clearRawPcmBuffer();
        if (!phraseToSpeak) {
          if (!continueTurn) {
            sessionObj.cartesiaBridge?.finishActiveContext();
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }
        const norm = normalizeTranscriptWords(phraseToSpeak);
        if (
          norm &&
          norm === sessionObj.lastDeepgramSpokenNorm &&
          Date.now() - sessionObj.lastDeepgramSpokenAt < 1200
        ) {
          if (!continueTurn) {
            safeSend({ type: 'interim_transcript', text: '' });
          }
          return;
        }
        if (norm) {
          sessionObj.lastDeepgramSpokenNorm = norm;
          sessionObj.lastDeepgramSpokenAt = Date.now();
        }
        void flushTranscriptToVoice(phraseToSpeak, { continueTurn });
      };

      const splitCompletedClause = (
        input: string,
      ): { clause: string; remainder: string } | null => {
        const trimmed = input.trim();
        if (trimmed.length < 18) return null;
        // Do not split right after a standalone leading laugh so "[laughter] wait a second" speaks in one breath
        const sentenceMatch = /^(.{14,}?[.!?])\s+(.+)$/.exec(trimmed);
        if (sentenceMatch && !/^\[laughter\][.!?]?$/i.test(sentenceMatch[1].trim())) {
          return {
            clause: sentenceMatch[1].trim(),
            remainder: sentenceMatch[2].trim(),
          };
        }
        // Split continuous unpunctuated speech at natural comma/semicolon clauses early (~68 chars) for faster streaming TTFB
        if (trimmed.length >= 68) {
          const commaMatch = /^(.{36,}?[,;:])\s+(.+)$/.exec(trimmed);
          if (commaMatch) {
            return {
              clause: commaMatch[1].trim(),
              remainder: commaMatch[2].trim(),
            };
          }
        }
        return null;
      };

      const ensureDeepgramLiveStt = () => {
        const dgKey = getDeepgramApiKey();
        if (
          !dgKey ||
          sessionObj.dgDisabled ||
          sessionObj.dgFatalError ||
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.dgWs ||
          sessionObj.dgConnecting
        ) {
          return;
        }
        if (sessionObj.dgReconnectTimer) {
          clearTimeout(sessionObj.dgReconnectTimer);
          sessionObj.dgReconnectTimer = null;
        }
        const tiers = ['flux', 'nova-3', 'nova-2'] as const;
        const sttLang = sessionObj.dgLanguage || 'en-US';
        const baseLang = sttLang.split('-')[0].toLowerCase();
        const isEnglish = baseLang === 'en';
        const isMulti = sttLang.toLowerCase() === 'multi';
        const fluxSupportedNonEn = new Set([
          'es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl', 'tr', 'ko', 'pl', 'id', 'sv', 'vi', 'uk',
        ]);
        if (
          sessionObj.dgModelIndex === 0 &&
          !isEnglish &&
          !isMulti &&
          !fluxSupportedNonEn.has(baseLang)
        ) {
          sessionObj.dgModelIndex = 1;
        }
        const activeTier = tiers[Math.min(sessionObj.dgModelIndex, tiers.length - 1)];
        sessionObj.dgTier = activeTier;
        const mipOptOut = (process.env.DEEPGRAM_MIP_OPT_OUT || '').toLowerCase() === 'true';
        const query = new URLSearchParams();
        if (activeTier === 'flux') {
          query.set('model', isEnglish ? 'flux-general-en' : 'flux-general-multi');
          if (!isEnglish && !isMulti && fluxSupportedNonEn.has(baseLang)) {
            query.set('language_hint', baseLang);
          }
          query.set('encoding', 'linear16');
          query.set('sample_rate', '16000');
          query.set('eot_threshold', '0.72');
          query.set('eager_eot_threshold', '0.50');
          query.set('eot_timeout_ms', '1800');
        } else {
          query.set('model', activeTier);
          query.set('language', activeTier === 'nova-3' ? sttLang : isMulti ? 'multi' : sttLang);
          query.set('encoding', 'linear16');
          query.set('sample_rate', '16000');
          query.set('channels', '1');
          query.set('interim_results', 'true');
          query.set('smart_format', 'true');
          query.set('numerals', 'true');
          query.set('endpointing', '450');
          query.set('utterance_end_ms', '1200');
          query.set('vad_events', 'true');
          query.set('punctuate', 'true');
          query.set('filler_words', 'true');
        }
        if (mipOptOut) {
          query.set('mip_opt_out', 'true');
        }
        if (activeTier === 'flux' || activeTier === 'nova-3') {
          let estTokens = 0;
          let addedTerms = 0;
          for (const term of sessionObj.dgKeyterms) {
            if (addedTerms >= 100) break;
            const words = term.split(/[\s'-]+/).filter(Boolean).length;
            const tokenCost = Math.max(1, Math.ceil(words * 1.45) + 1);
            if (estTokens + tokenCost > 440) break;
            query.append('keyterm', term);
            estTokens += tokenCost;
            addedTerms += 1;
          }
        }
        const dgUrl =
          activeTier === 'flux'
            ? `wss://api.deepgram.com/v2/listen?${query.toString()}`
            : `wss://api.deepgram.com/v1/listen?${query.toString()}`;

        sessionObj.dgConnecting = true;
        const dgSocket = new WebSocket(dgUrl, {
          headers: { Authorization: `Token ${dgKey}` },
        });
        sessionObj.dgWs = dgSocket;
        let openedOnce = false;
        let receivedApiError = false;
        let fatalAuthError = false;

        dgSocket.on('open', () => {
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts' || sessionObj.dgWs !== dgSocket) {
            try {
              dgSocket.close();
            } catch {
              // ignore
            }
            return;
          }
          openedOnce = true;
          sessionObj.dgConnecting = false;
          sessionObj.dgReady = true;
          sessionObj.dgReconnectAttempts = 0;
          sessionObj.dgFluxTurnActive = false;
          sessionObj.dgFluxTurnIndex = null;
          sessionObj.dgEagerWarmSent = false;
          if (sessionObj.dgKeepAliveTimer) clearInterval(sessionObj.dgKeepAliveTimer);
          sessionObj.dgKeepAliveTimer = setInterval(() => {
            if (dgSocket.readyState === WebSocket.OPEN) {
              try {
                if (activeTier === 'flux') {
                  // Deepgram /v2/listen rejects JSON KeepAlive; use protocol-level WebSocket ping
                  dgSocket.ping();
                } else {
                  dgSocket.send(JSON.stringify({ type: 'KeepAlive' }));
                }
              } catch {
                // ignore
              }
            }
          }, activeTier === 'flux' ? 5000 : 4500);
          while (sessionObj.dgPendingPcmQueue.length > 0 && dgSocket.readyState === WebSocket.OPEN) {
            const buf = sessionObj.dgPendingPcmQueue.shift();
            if (buf && buf.length > 0) {
              dgSocket.send(buf);
            }
          }
          safeSend({
            type: 'stt_ready',
            engine: sessionObj.engine,
            provider: `deepgram-${activeTier}`,
            deepgramTier: activeTier,
          });
        });

        dgSocket.on('message', (raw) => {
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts' || sessionObj.dgWs !== dgSocket) {
            return;
          }
          try {
            const msg = JSON.parse(raw.toString()) as {
              type?: string;
              event?: string;
              turn_index?: number;
              transcript?: string;
              words?: DeepgramWordInfo[];
              end_of_turn_confidence?: number;
              trigger?: string;
              error?: string;
              err_msg?: string;
              description?: string;
              code?: string;
              is_final?: boolean;
              speech_final?: boolean;
              from_finalize?: boolean;
              channel?: { alternatives?: Array<DeepgramAlternativeInfo> };
            };

            if (msg.type === 'Warning') {
              return;
            }

            if (msg.type === 'Error' || msg.error || msg.err_msg) {
              const errDesc = String(msg.description || msg.err_msg || msg.error || '');
              receivedApiError = true;
              if (/\b(401|403|unauthorized|forbidden|invalid.*key)\b/i.test(errDesc)) {
                fatalAuthError = true;
              }
              console.warn(`Deepgram (${activeTier}) error frame:`, errDesc);
              try {
                dgSocket.close();
              } catch {
                // ignore
              }
              return;
            }

            if (activeTier === 'flux' && msg.type === 'TurnInfo') {
              const msgTurnIdx = typeof msg.turn_index === 'number' ? msg.turn_index : null;
              if (msgTurnIdx !== null && sessionObj.dgSpokenTurnIndices.has(msgTurnIdx)) {
                return;
              }
              if (msgTurnIdx !== null && msgTurnIdx !== sessionObj.dgFluxTurnIndex) {
                sessionObj.dgFluxTurnIndex = msgTurnIdx;
                sessionObj.dgTurnConsumedNorm = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.dgEagerWarmSent = false;
              }

              let cleanTurnText = cleanDeepgramAlternative({
                transcript: msg.transcript,
                words: msg.words,
                // Flux TurnInfo.end_of_turn_confidence measures turn completion, NOT word recognition accuracy
                confidence: 1,
              });

              if (sessionObj.dgWaitSpokenWords.length > 0) {
                if (Date.now() - sessionObj.dgWaitSpokenAt >= 1200) {
                  sessionObj.dgWaitSpokenWords = [];
                } else if (cleanTurnText) {
                  cleanTurnText = sanitizeTranscriptPhrase(
                    consumeSpokenPrefixWords(cleanTurnText, sessionObj.dgWaitSpokenWords),
                  );
                }
              }

              if (cleanTurnText && sessionObj.dgTurnConsumedNorm) {
                const consumedWords = sessionObj.dgTurnConsumedNorm.split(' ').filter(Boolean);
                cleanTurnText = sanitizeTranscriptPhrase(
                  consumeSpokenPrefixWords(cleanTurnText, consumedWords),
                );
              }

              const combinedTurnText =
                sessionObj.dgFinalBuffer && cleanTurnText
                  ? mergeTranscriptChunk(sessionObj.dgFinalBuffer, cleanTurnText)
                  : sessionObj.dgFinalBuffer || cleanTurnText;

              if (msg.event === 'EagerEndOfTurn') {
                sessionObj.dgFluxTurnActive = true;
                if (!sessionObj.dgEagerWarmSent) {
                  sessionObj.dgEagerWarmSent = true;
                  warmActiveTtsBridge();
                }
                sessionObj.latestInterimText = combinedTurnText;
                sessionObj.dgTurnLastTranscript = combinedTurnText;
                safeSend({ type: 'interim_transcript', text: combinedTurnText });
                return;
              }

              if (msg.event === 'TurnResumed') {
                sessionObj.dgFluxTurnActive = true;
                sessionObj.dgEagerWarmSent = false;
                sessionObj.latestInterimText = combinedTurnText;
                sessionObj.dgTurnLastTranscript = combinedTurnText;
                safeSend({ type: 'interim_transcript', text: combinedTurnText });
                return;
              }

              if (msg.event === 'StartOfTurn' || msg.event === 'Update') {
                sessionObj.dgFluxTurnActive = true;
                if (sessionObj.dgFlushTimer) {
                  clearTimeout(sessionObj.dgFlushTimer);
                  sessionObj.dgFlushTimer = null;
                }
                let displayText = combinedTurnText;
                if (displayText && !sessionObj.dgFinalizePending && !sessionObj.dgFinalWaitTimer) {
                  const split = splitCompletedClause(displayText);
                  if (split && split.clause) {
                    const clauseNorm = normalizeTranscriptWords(split.clause);
                    if (clauseNorm) {
                      sessionObj.dgTurnConsumedNorm = normalizeTranscriptWords(
                        sessionObj.dgTurnConsumedNorm
                          ? `${sessionObj.dgTurnConsumedNorm} ${clauseNorm}`
                          : clauseNorm,
                      );
                    }
                    sessionObj.dgFinalBuffer = split.clause;
                    flushDeepgramBuffer(true);
                    displayText = split.remainder;
                  }
                }
                sessionObj.latestInterimText = displayText;
                sessionObj.dgTurnLastTranscript = displayText;
                safeSend({ type: 'interim_transcript', text: displayText });
                return;
              }

              if (msg.event === 'EndOfTurn') {
                const wasFinalizePending = Boolean(sessionObj.dgFinalizePending || sessionObj.dgFinalWaitTimer);
                sessionObj.dgFluxTurnActive = false;
                sessionObj.dgTurnConsumedNorm = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.latestInterimText = '';
                sessionObj.dgEagerWarmSent = false;
                if (sessionObj.dgFinalWaitTimer) {
                  clearTimeout(sessionObj.dgFinalWaitTimer);
                  sessionObj.dgFinalWaitTimer = null;
                }
                sessionObj.dgFinalizePending = false;
                sessionObj.dgFinalBuffer = combinedTurnText.trim();

                if (!sessionObj.dgFinalBuffer) {
                  markFluxTurnSpoken(msgTurnIdx ?? sessionObj.dgFluxTurnIndex);
                  sessionObj.cartesiaBridge?.finishActiveContext();
                  safeSend({ type: 'interim_transcript', text: '' });
                  return;
                }
                const isLaughOnly = /^\[laughter\]$/i.test(sessionObj.dgFinalBuffer);
                if (isLaughOnly && msg.trigger !== 'manual' && !wasFinalizePending) {
                  if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                  safeSend({ type: 'interim_transcript', text: sessionObj.dgFinalBuffer });
                  sessionObj.dgFlushTimer = setTimeout(() => {
                    flushDeepgramBuffer(false);
                  }, 680);
                } else {
                  flushDeepgramBuffer(false);
                }
                return;
              }
              return;
            }

            if (msg.type === 'Results') {
              const alt0 = msg.channel?.alternatives?.[0];
              let rawText = cleanDeepgramAlternative(alt0);
              if (!msg.is_final) {
                sessionObj.latestInterimText = rawText;
                const preview = [sessionObj.dgFinalBuffer, rawText].filter(Boolean).join(' ').trim();
                safeSend({ type: 'interim_transcript', text: preview });
                return;
              }

              sessionObj.latestInterimText = '';
              if (sessionObj.dgWaitSpokenWords.length > 0) {
                if (Date.now() - sessionObj.dgWaitSpokenAt >= 1200) {
                  sessionObj.dgWaitSpokenWords = [];
                } else if (rawText) {
                  rawText = sanitizeTranscriptPhrase(
                    consumeSpokenPrefixWords(rawText, sessionObj.dgWaitSpokenWords),
                  );
                }
              }

              if (rawText) {
                sessionObj.dgFinalBuffer = sessionObj.dgFinalBuffer
                  ? mergeTranscriptChunk(sessionObj.dgFinalBuffer, rawText)
                  : rawText;
                safeSend({ type: 'interim_transcript', text: sessionObj.dgFinalBuffer });
              }

              if (sessionObj.dgFinalWaitTimer || sessionObj.dgFinalizePending) {
                if (msg.from_finalize || msg.speech_final) {
                  flushDeepgramBuffer(false);
                }
                return;
              }

              const buf = sessionObj.dgFinalBuffer.trim();
              if (!buf) {
                safeSend({ type: 'interim_transcript', text: '' });
                return;
              }

              // Stream completed sentences while user keeps talking without stranding remainder text
              const split = !msg.speech_final && !msg.from_finalize ? splitCompletedClause(buf) : null;
              if (split && split.clause) {
                sessionObj.dgFinalBuffer = split.clause;
                flushDeepgramBuffer(true);
                sessionObj.dgFinalBuffer = split.remainder;
                if (split.remainder) {
                  safeSend({ type: 'interim_transcript', text: split.remainder });
                  if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                  const remWaitMs = /^\[laughter\]$/i.test(split.remainder.trim())
                    ? 760
                    : /[.!?]$/.test(split.remainder.trim())
                      ? 110
                      : 340;
                  sessionObj.dgFlushTimer = setTimeout(() => {
                    flushDeepgramBuffer(false);
                  }, remWaitMs);
                }
                return;
              }

              const isLaughOnly = /^\[laughter\]$/i.test(buf);
              const shouldFlushNow = Boolean(
                (!isLaughOnly && (msg.speech_final || msg.from_finalize)) ||
                  (isLaughOnly && msg.from_finalize) ||
                  buf.length >= 115,
              );
              if (shouldFlushNow) {
                flushDeepgramBuffer(false);
              } else {
                if (sessionObj.dgFlushTimer) clearTimeout(sessionObj.dgFlushTimer);
                const flushWaitMs = isLaughOnly ? 780 : /[.!?]$/.test(buf) ? 110 : 340;
                sessionObj.dgFlushTimer = setTimeout(() => {
                  flushDeepgramBuffer(false);
                }, flushWaitMs);
              }
            } else if (msg.type === 'UtteranceEnd') {
              if (sessionObj.dgFinalBuffer.trim() && !sessionObj.dgFinalizePending) {
                flushDeepgramBuffer(false);
              } else {
                sessionObj.cartesiaBridge?.finishActiveContext();
              }
            }
          } catch {
            // ignore malformed Deepgram JSON
          }
        });

        dgSocket.on('error', (err) => {
          console.warn(`Deepgram Live STT (${activeTier}) error:`, err.message);
          if (/\b(401|403)\b/.test(err.message)) {
            fatalAuthError = true;
          }
        });

        dgSocket.on('close', () => {
          if (sessionObj.dgKeepAliveTimer) {
            clearInterval(sessionObj.dgKeepAliveTimer);
            sessionObj.dgKeepAliveTimer = null;
          }
          if (sessionObj.dgWs !== dgSocket) return;
          sessionObj.dgWs = null;
          sessionObj.dgConnecting = false;
          sessionObj.dgReady = false;
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') return;

          if (fatalAuthError) {
            sessionObj.dgFatalError = true;
            sessionObj.dgDisabled = true;
            if (process.env.GEMINI_API_KEY) {
              safeSend({
                type: 'engine_notice',
                message: 'Deepgram authentication failed (check DEEPGRAM_API_KEY). Switching to Gemini Live STT.',
              });
              void ensureGeminiLiveStt();
            }
            return;
          }

          if ((!openedOnce || receivedApiError) && sessionObj.dgModelIndex < tiers.length - 1) {
            sessionObj.dgModelIndex += 1;
            ensureDeepgramLiveStt();
            return;
          }

          if (openedOnce && !receivedApiError && sessionObj.dgReconnectAttempts < 3) {
            const delayMs = 250 * Math.pow(2, sessionObj.dgReconnectAttempts);
            sessionObj.dgReconnectAttempts += 1;
            sessionObj.dgReconnectTimer = setTimeout(() => {
              sessionObj.dgReconnectTimer = null;
              ensureDeepgramLiveStt();
            }, delayMs);
            return;
          }

          sessionObj.dgDisabled = true;
          if (process.env.GEMINI_API_KEY) {
            safeSend({
              type: 'engine_notice',
              message:
                'Could not sustain Deepgram streaming WS (check DEEPGRAM_API_KEY). Falling back to Gemini Live STT automatically.',
            });
            void ensureGeminiLiveStt();
          }
        });
      };

      const ensureLiveStt = () => {
        if (getDeepgramApiKey() && !sessionObj.dgDisabled) {
          ensureDeepgramLiveStt();
        } else {
          void ensureGeminiLiveStt();
        }
      };

      const closeLiveStt = (clearPendingAudio = true) => {
        closeDeepgramLiveStt();
        closeGeminiLiveStt(clearPendingAudio);
      };

      const resolveVerifiedVoiceForSession = async (): Promise<{
        ok: boolean;
        reason?: string;
        referenceAudioUrl?: string;
      }> => {
        if (!isSupabaseServerConfigured()) {
          return { ok: true };
        }
        try {
          const admin = getSupabaseAdmin(token);
          const { data: wsVoices } = await admin
            .from('cloned_voices')
            .select('*')
            .eq('workspace_id', workspace.id);
          const list = (wsVoices || []) as Array<Record<string, unknown>>;
          const targetId = (sessionObj.voiceId || '').trim();
          let matched = list.find(
            (v) => (targetId && (v.id === targetId || v.voice_id === targetId)),
          );
          if (!matched && !targetId && workspace.active_voice_doc_id) {
            matched = list.find((v) => v.id === workspace.active_voice_doc_id);
          }

          if (!matched) {
            // If user specified a custom Seed-VC / external voice that isn't a built-in Gemini preset, allow external default only if no unowned conflict
            if (targetId && sessionObj.engine === 'rvc-stream') {
              return {
                ok: false,
                reason: 'Selected voice was not found in your verified voice library.',
              };
            }
            return { ok: true };
          }

          if (matched.owner_id !== user.uid) {
            return {
              ok: false,
              reason: 'Only the owner of a voice can use it in live calls.',
            };
          }
          if (matched.verification_status !== 'verified' || !matched.consent_accepted) {
            return {
              ok: false,
              reason:
                'Voice must pass live speaker verification and consent before use. Microphone muted for safety.',
            };
          }
          if (matched.sample_storage_path) {
            const signedUrl = await runWithSupabaseAccessToken(token, () =>
              createSignedVoiceUrl(String(matched.sample_storage_path), 3600),
            );
            sessionObj.rvcReferenceAudioUrl = signedUrl;
            return { ok: true, referenceAudioUrl: signedUrl };
          }
          return { ok: true };
        } catch (err) {
          return {
            ok: false,
            reason: err instanceof Error ? err.message : 'Unable to verify voice ownership.',
          };
        }
      };

      const closeRvcStream = () => {
        if (sessionObj.rvcReconnectTimer) {
          clearTimeout(sessionObj.rvcReconnectTimer);
          sessionObj.rvcReconnectTimer = null;
        }
        if (sessionObj.rvcBurstTimer) {
          clearTimeout(sessionObj.rvcBurstTimer);
          sessionObj.rvcBurstTimer = null;
        }
        if (sessionObj.rvcWatchdogTimer) {
          clearTimeout(sessionObj.rvcWatchdogTimer);
          sessionObj.rvcWatchdogTimer = null;
        }
        if (sessionObj.rvcInitWatchdogTimer) {
          clearTimeout(sessionObj.rvcInitWatchdogTimer);
          sessionObj.rvcInitWatchdogTimer = null;
        }
        sessionObj.rvcActiveBurst = false;
        sessionObj.rvcConnecting = false;
        sessionObj.rvcReady = false;
        sessionObj.rvcWorkerReady = false;
        sessionObj.rvcPendingChunks = [];
        if (sessionObj.rvcWs) {
          const oldWs = sessionObj.rvcWs;
          sessionObj.rvcWs = null;
          try {
            oldWs.close();
          } catch {
            // ignore
          }
        }
      };

      const triggerRvcFailClosed = (reason: string) => {
        if (sessionObj.rvcConversionFailed) return;
        sessionObj.rvcConversionFailed = true;
        closeRvcStream();
        const stream = twilioLiveStreams.get(sessionObj.callSid);
        if (stream?.bidirectional) {
          stream.pacer.clear();
        }
        safeSend({
          type: 'conversion_failed',
          muted: true,
          message: reason,
        });
      };

      const ensureRvcStream = async () => {
        if (
          sessionObj.closed ||
          sessionObj.engine !== 'rvc-stream' ||
          sessionObj.rvcWs ||
          sessionObj.rvcConnecting
        ) {
          return;
        }
        sessionObj.rvcConversionFailed = false;
        sessionObj.rvcWorkerReady = false;

        const rvc = getRvcConfig();
        if (!rvc.configured) {
          triggerRvcFailClosed(
            rvc.error ||
              'Seed-VC conversion worker is not configured (SEED_VC_WS_URL). Microphone muted so your raw voice is never sent.',
          );
          return;
        }

        const voiceCheck = await resolveVerifiedVoiceForSession();
        if (!voiceCheck.ok) {
          triggerRvcFailClosed(voiceCheck.reason || 'Voice verification required before streaming.');
          return;
        }

        if (sessionObj.closed || sessionObj.engine !== 'rvc-stream') return;

        sessionObj.rvcConnecting = true;
        const rvcSocket = new WebSocket(
          rvc.wsUrl,
          rvc.apiKey ? { headers: { Authorization: `Bearer ${rvc.apiKey}` } } : undefined,
        );
        sessionObj.rvcWs = rvcSocket;
        let workerConfirmedReady = false;

        const finishBurst = () => {
          if (sessionObj.rvcBurstTimer) {
            clearTimeout(sessionObj.rvcBurstTimer);
            sessionObj.rvcBurstTimer = null;
          }
          if (sessionObj.rvcActiveBurst) {
            sessionObj.rvcActiveBurst = false;
            flushTwilioStreamTail(sessionObj.callSid);
            const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
            if (sessionObj.mode === 'pstn') {
              markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
            }
            safeSend({
              type: 'spoken',
              text: '(Seed-VC Live Stream)',
              provider: 'self-hosted-seedvc',
              estimatedCostCents: 0,
              pacerRemainingMs,
            });
          }
        };

        rvcSocket.on('open', () => {
          if (sessionObj.closed || sessionObj.engine !== 'rvc-stream' || sessionObj.rvcWs !== rvcSocket) {
            try {
              rvcSocket.close();
            } catch {
              // ignore
            }
            return;
          }
          sessionObj.rvcConnecting = false;
          sessionObj.rvcReady = true;
          sessionObj.rvcReconnectAttempts = 0;
          if (sessionObj.rvcInitWatchdogTimer) clearTimeout(sessionObj.rvcInitWatchdogTimer);
          sessionObj.rvcInitWatchdogTimer = setTimeout(() => {
            sessionObj.rvcInitWatchdogTimer = null;
            if (
              !sessionObj.closed &&
              sessionObj.engine === 'rvc-stream' &&
              !sessionObj.rvcWorkerReady &&
              !sessionObj.rvcConversionFailed
            ) {
              triggerRvcFailClosed(
                'Seed-VC worker model warm-up timed out (15s). Microphone muted so raw voice is never sent.',
              );
            }
          }, 15_000);
          try {
            rvcSocket.send(
              JSON.stringify({
                type: 'config',
                voiceId: sessionObj.voiceId || 'default',
                referenceAudioUrl: sessionObj.rvcReferenceAudioUrl || undefined,
                inputSampleRate: 16000,
                outputFormat: 'mulaw_8000',
                chunkMs: 40,
                binaryAudio: true,
                pitchShift: sessionObj.rvcPitchShift,
                f0Condition: sessionObj.rvcF0Condition,
              }),
            );
          } catch {
            // ignore
          }
          safeSend({ type: 'rvc_connecting', engine: 'rvc-stream' });
        });

        rvcSocket.on('message', (data, isBinary) => {
          if (
            sessionObj.closed ||
            sessionObj.engine !== 'rvc-stream' ||
            sessionObj.rvcWs !== rvcSocket ||
            sessionObj.rvcConversionFailed
          ) {
            return;
          }
          if (sessionObj.rvcWatchdogTimer) {
            clearTimeout(sessionObj.rvcWatchdogTimer);
            sessionObj.rvcWatchdogTimer = null;
          }

          const emitConvertedMulaw = (mulawChunk: Buffer, delayMs?: number) => {
            if (mulawChunk.length === 0 || sessionObj.rvcConversionFailed) return;
            if (!sessionObj.rvcActiveBurst) {
              sessionObj.rvcActiveBurst = true;
              safeSend({ type: 'synthesizing', text: 'Seed-VC live converting...', delayMs });
            } else if (typeof delayMs === 'number') {
              safeSend({ type: 'conversion_metrics', delayMs });
            }
            if (sessionObj.rvcBurstTimer) clearTimeout(sessionObj.rvcBurstTimer);
            sessionObj.rvcBurstTimer = setTimeout(finishBurst, 650);
            emitMulawChunkToTargets({
              callSid: sessionObj.callSid,
              mulawChunk,
              browserWs: ws,
              sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
            });
          };

          if (isBinary) {
            const binBuf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            // Protocol v2 binary frame: "SVC2" (4B) + Float32LE delayMs (4B) + G.711 mulaw payload
            if (
              binBuf.length > 8 &&
              binBuf[0] === 0x53 &&
              binBuf[1] === 0x56 &&
              binBuf[2] === 0x43 &&
              binBuf[3] === 0x32
            ) {
              const delayMs = Number(binBuf.readFloatLE(4).toFixed(1));
              emitConvertedMulaw(binBuf.subarray(8), delayMs);
            } else {
              emitConvertedMulaw(binBuf);
            }
            return;
          }

          try {
            const parsed = JSON.parse(data.toString()) as {
              type?: string;
              mulawBase64?: string;
              delayMs?: number;
              message?: string;
              model?: string;
            };
            if (parsed.type === 'audio_mulaw' && parsed.mulawBase64) {
              emitConvertedMulaw(Buffer.from(parsed.mulawBase64, 'base64'), parsed.delayMs);
            } else if (parsed.type === 'ready') {
              workerConfirmedReady = true;
              sessionObj.rvcWorkerReady = true;
              if (sessionObj.rvcInitWatchdogTimer) {
                clearTimeout(sessionObj.rvcInitWatchdogTimer);
                sessionObj.rvcInitWatchdogTimer = null;
              }
              while (sessionObj.rvcPendingChunks.length > 0 && rvcSocket.readyState === WebSocket.OPEN) {
                const buf = sessionObj.rvcPendingChunks.shift();
                if (buf && buf.length > 0) {
                  rvcSocket.send(buf);
                }
              }
              safeSend({ type: 'rvc_ready', engine: 'rvc-stream', model: parsed.model });
            } else if (parsed.type === 'flushed' || parsed.type === 'turn_done') {
              finishBurst();
            } else if (parsed.type === 'error' && parsed.message) {
              triggerRvcFailClosed(
                `Seed-VC conversion error: ${parsed.message}. Microphone muted so raw voice is never sent.`,
              );
            }
          } catch {
            // ignore malformed control frame
          }
        });

        rvcSocket.on('error', (err) => {
          console.warn('Seed-VC worker WS error:', err.message);
          if (sessionObj.rvcWs === rvcSocket) {
            sessionObj.rvcConnecting = false;
            sessionObj.rvcReady = false;
            sessionObj.rvcWorkerReady = false;
            if (!sessionObj.closed && sessionObj.engine === 'rvc-stream' && !workerConfirmedReady) {
              triggerRvcFailClosed(
                `Seed-VC worker connection failed (${err.message}). Microphone muted so your raw voice is never sent.`,
              );
            }
          }
        });

        rvcSocket.on('close', () => {
          if (sessionObj.rvcWs === rvcSocket) {
            sessionObj.rvcWs = null;
            sessionObj.rvcConnecting = false;
            sessionObj.rvcReady = false;
            sessionObj.rvcWorkerReady = false;
            if (sessionObj.rvcInitWatchdogTimer) {
              clearTimeout(sessionObj.rvcInitWatchdogTimer);
              sessionObj.rvcInitWatchdogTimer = null;
            }
            finishBurst();
            if (!sessionObj.closed && sessionObj.engine === 'rvc-stream' && !sessionObj.rvcConversionFailed) {
              if (workerConfirmedReady && sessionObj.rvcReconnectAttempts < 1) {
                sessionObj.rvcReconnectAttempts += 1;
                safeSend({
                  type: 'engine_notice',
                  message: 'Seed-VC worker socket dropped; reconnecting (mic buffered, raw voice blocked)...',
                });
                sessionObj.rvcReconnectTimer = setTimeout(() => {
                  sessionObj.rvcReconnectTimer = null;
                  void ensureRvcStream();
                }, 300);
                return;
              }
              triggerRvcFailClosed(
                'Seed-VC conversion worker disconnected mid-call. Microphone muted so your raw voice is never sent.',
              );
            }
          }
        });
      };

      safeSend({
        type: 'ready',
        engine: sessionObj.engine,
        deepgramConfigured: Boolean(getDeepgramApiKey()),
        speechToSpeechAvailable: Boolean(process.env.ELEVENLABS_API_KEY),
        rvcConfigured: getRvcConfig().configured,
        seedVcConfigured: getRvcConfig().configured,
        binaryPcmSupported: true,
        twilioStreamConnected: Boolean(
          twilioLiveStreams.get(callSid) || liveCallStore.get(callSid)?.twimlStarted,
        ),
      });

      if (sessionObj.engine === 'streaming-stt-tts') {
        ensureLiveStt();
      } else if (sessionObj.engine === 'rvc-stream') {
        void ensureRvcStream();
      }

      const handlePcm16Frame = (pcmBuf: Buffer, kind: 'mic_pcm16' | 'rvc_pcm16') => {
        if (pcmBuf.length === 0) return;
        const frameRms = computePcm16Rms(pcmBuf);
        const isKeepClockSilence = frameRms < 0.0005;
        if (!isKeepClockSilence) {
          sessionObj.lastMicAudioAt = Date.now();
        }

        if (kind === 'rvc_pcm16' && sessionObj.engine === 'rvc-stream') {
          if (sessionObj.rvcConversionFailed) return;
          if (!sessionObj.rvcWs && !sessionObj.rvcConnecting) {
            void ensureRvcStream();
          }
          if (sessionObj.rvcConversionFailed) return;
          if (
            sessionObj.rvcWorkerReady &&
            !sessionObj.rvcWatchdogTimer &&
            frameRms >= 0.008
          ) {
            sessionObj.rvcWatchdogTimer = setTimeout(() => {
              sessionObj.rvcWatchdogTimer = null;
              if (
                !sessionObj.closed &&
                sessionObj.engine === 'rvc-stream' &&
                !sessionObj.rvcConversionFailed
              ) {
                triggerRvcFailClosed(
                  'Seed-VC worker timed out before returning converted audio. Microphone muted so raw voice is never sent.',
                );
              }
            }, 4500);
          }
          if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN && sessionObj.rvcWorkerReady) {
            sessionObj.rvcWs.send(pcmBuf);
          } else if (getRvcConfig().configured) {
            sessionObj.rvcPendingChunks.push(pcmBuf);
            if (sessionObj.rvcPendingChunks.length > 60) {
              sessionObj.rvcPendingChunks.shift();
            }
          }
          return;
        }

        if (kind === 'mic_pcm16' && sessionObj.engine === 'streaming-stt-tts') {
          if (getDeepgramApiKey() && !sessionObj.dgDisabled) {
            if (!isKeepClockSilence && (sessionObj.dgFinalizePending || sessionObj.dgFinalWaitTimer)) {
              const pendingCombined =
                sessionObj.dgFinalBuffer.trim() && sanitizeTranscriptPhrase(sessionObj.latestInterimText)
                  ? mergeTranscriptChunk(
                      sessionObj.dgFinalBuffer.trim(),
                      sanitizeTranscriptPhrase(sessionObj.latestInterimText),
                    )
                  : sessionObj.dgFinalBuffer.trim() || sanitizeTranscriptPhrase(sessionObj.latestInterimText);
              if (sessionObj.dgFinalWaitTimer) {
                clearTimeout(sessionObj.dgFinalWaitTimer);
                sessionObj.dgFinalWaitTimer = null;
              }
              sessionObj.dgFinalizePending = false;
              sessionObj.dgTurnConsumedNorm = '';
              sessionObj.dgTurnLastTranscript = '';
              sessionObj.dgFluxTurnActive = false;
              if (pendingCombined) {
                sessionObj.dgFinalBuffer = pendingCombined;
                flushDeepgramBuffer(false);
              }
            }
            if (!sessionObj.dgWs && !sessionObj.dgConnecting && !sessionObj.dgReconnectTimer) {
              ensureDeepgramLiveStt();
            }
            if (!isKeepClockSilence) {
              sessionObj.dgAudioSinceFlush = true;
            }
            if (sessionObj.dgWs && sessionObj.dgWs.readyState === WebSocket.OPEN) {
              sessionObj.dgWs.send(pcmBuf);
            } else {
              sessionObj.dgPendingPcmQueue.push(pcmBuf);
              if (sessionObj.dgPendingPcmQueue.length > 120) {
                sessionObj.dgPendingPcmQueue.shift();
              }
            }
            return;
          }

          if (sessionObj.pendingTurnReset || sessionObj.turnSpokenLocked) {
            if (
              sessionObj.turnSpokenLocked ||
              sessionObj.turnSpokenNorm ||
              Date.now() - sessionObj.turnEndedAt >= 200
            ) {
              if (sessionObj.pendingTextBuffer.trim() || sessionObj.latestInterimText.trim()) {
                void flushTranscriptToVoice();
              }
              rotateGeminiLiveStt();
            } else {
              sessionObj.pendingTurnReset = false;
              if (sessionObj.turnResetTimer) {
                clearTimeout(sessionObj.turnResetTimer);
                sessionObj.turnResetTimer = null;
              }
            }
          }

          sessionObj.pendingRawPcmChunks.push(pcmBuf);
          sessionObj.pendingRawPcmBytes += pcmBuf.length;
          while (sessionObj.pendingRawPcmBytes > 384_000 && sessionObj.pendingRawPcmChunks.length > 1) {
            const dropped = sessionObj.pendingRawPcmChunks.shift();
            if (dropped) sessionObj.pendingRawPcmBytes -= dropped.length;
          }
          if (!sessionObj.geminiSession && sessionObj.connectingGeneration !== sessionObj.sttGeneration) {
            void ensureGeminiLiveStt();
          }
          const pcm16Base64 = pcmBuf.toString('base64');
          if (sessionObj.geminiSession) {
            sessionObj.turnAudioSent = true;
            sessionObj.seenTurnCompleteSinceAudio = false;
            sessionObj.geminiSession.sendRealtimeInput({
              audio: { data: pcm16Base64, mimeType: 'audio/pcm;rate=16000' },
            });
          } else {
            sessionObj.pendingPcmQueue.push(pcm16Base64);
            if (sessionObj.pendingPcmQueue.length > 120) {
              sessionObj.pendingPcmQueue.shift();
            }
          }
        }
      };

      ws.on('message', async (rawData, isBinary) => {
        try {
          if (isBinary) {
            const binBuf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData as ArrayBuffer);
            if (binBuf.length > 1) {
              const tag = binBuf[0];
              const pcmPayload = binBuf.subarray(1);
              if (tag === 0x01) {
                handlePcm16Frame(pcmPayload, 'mic_pcm16');
              } else if (tag === 0x02) {
                handlePcm16Frame(pcmPayload, 'rvc_pcm16');
              }
            }
            return;
          }

          const msg = JSON.parse(rawData.toString()) as {
            type?: string;
            engine?: 'streaming-stt-tts' | 'speech-to-speech' | 'rvc-stream';
            voiceProvider?: string;
            voiceId?: string;
            stylePrompt?: string;
            baseVoiceName?: string;
            monitorSelf?: boolean;
            echoGuardEnabled?: boolean;
            pitchShift?: number;
            f0Condition?: boolean;
            keyterms?: string[];
            sttLanguage?: string;
            active?: boolean;
            pcm16Base64?: string;
            wavBase64?: string;
            text?: string;
          };

          if (msg.type === 'mic_activity') {
            sessionObj.userMicSpeaking = Boolean(msg.active);
            if (msg.active) {
              sessionObj.lastMicAudioAt = Date.now();
            }
            return;
          }

          if (msg.type === 'clear_mic_buffer') {
            sessionObj.userMicSpeaking = false;
            sessionObj.dgFinalBuffer = '';
            sessionObj.latestInterimText = '';
            sessionObj.dgPendingPcmQueue = [];
            sessionObj.dgFinalizePending = false;
            sessionObj.dgAudioSinceFlush = false;
            sessionObj.pendingTextBuffer = '';
            sessionObj.pendingPcmQueue = [];
            clearRawPcmBuffer();
            if (sessionObj.dgFlushTimer) {
              clearTimeout(sessionObj.dgFlushTimer);
              sessionObj.dgFlushTimer = null;
            }
            if (sessionObj.dgFinalWaitTimer) {
              clearTimeout(sessionObj.dgFinalWaitTimer);
              sessionObj.dgFinalWaitTimer = null;
            }
            if (sessionObj.flushTimer) {
              clearTimeout(sessionObj.flushTimer);
              sessionObj.flushTimer = null;
            }
            if (sessionObj.finalWaitTimer) {
              clearTimeout(sessionObj.finalWaitTimer);
              sessionObj.finalWaitTimer = null;
            }
            safeSend({ type: 'interim_transcript', text: '' });
            return;
          }

          if (msg.type === 'config') {
            const voiceIdChanged =
              typeof msg.voiceId === 'string' && msg.voiceId !== sessionObj.voiceId;
            if (msg.voiceProvider) sessionObj.voiceProvider = msg.voiceProvider;
            if (typeof msg.voiceId === 'string') sessionObj.voiceId = msg.voiceId;
            if (typeof msg.stylePrompt === 'string') sessionObj.stylePrompt = msg.stylePrompt;
            if (msg.baseVoiceName) sessionObj.baseVoiceName = msg.baseVoiceName;
            if (typeof msg.monitorSelf === 'boolean') sessionObj.monitorSelf = msg.monitorSelf;
            if (typeof msg.echoGuardEnabled === 'boolean') sessionObj.echoGuardEnabled = msg.echoGuardEnabled;
            if (typeof msg.pitchShift === 'number' && Number.isFinite(msg.pitchShift)) {
              sessionObj.rvcPitchShift = Math.max(-12, Math.min(12, Math.round(msg.pitchShift)));
            }
            if (typeof msg.f0Condition === 'boolean') {
              sessionObj.rvcF0Condition = msg.f0Condition;
            }
            let sttLangChanged = false;
            if (typeof msg.sttLanguage === 'string' && msg.sttLanguage.trim()) {
              const nextLang = msg.sttLanguage.trim().slice(0, 16);
              if (nextLang !== sessionObj.dgLanguage) {
                sessionObj.dgLanguage = nextLang;
                sttLangChanged = true;
              }
            }
            let keytermsChanged = false;
            if (Array.isArray(msg.keyterms)) {
              const seenTerms = new Set<string>();
              const sanitizedTerms: string[] = [];
              let estTokens = 0;
              for (const rawTerm of msg.keyterms) {
                if (typeof rawTerm !== 'string') continue;
                const clean = rawTerm
                  .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
                  .replace(/\s+/g, ' ')
                  .trim();
                const lower = clean.toLowerCase();
                if (clean.length < 2 || clean.length > 48 || seenTerms.has(lower)) continue;
                const words = clean.split(/[\s'-]+/).filter(Boolean).length;
                const tokenCost = Math.max(1, Math.ceil(words * 1.45) + 1);
                if (estTokens + tokenCost > 440 || sanitizedTerms.length >= 100) break;
                seenTerms.add(lower);
                sanitizedTerms.push(clean);
                estTokens += tokenCost;
              }
              keytermsChanged =
                sanitizedTerms.length !== sessionObj.dgKeyterms.length ||
                sanitizedTerms.some((t, idx) => t !== sessionObj.dgKeyterms[idx]);
              sessionObj.dgKeyterms = sanitizedTerms;
              if (
                keytermsChanged &&
                !sttLangChanged &&
                sessionObj.engine === 'streaming-stt-tts' &&
                sessionObj.dgWs?.readyState === WebSocket.OPEN &&
                sessionObj.dgTier === 'flux'
              ) {
                try {
                  sessionObj.dgWs.send(
                    JSON.stringify({ type: 'Configure', keyterms: sessionObj.dgKeyterms }),
                  );
                } catch {
                  // ignore dynamic configure error
                }
              }
            }
            if (
              (sttLangChanged ||
                (keytermsChanged &&
                  sessionObj.dgTier !== 'flux' &&
                  sessionObj.dgWs?.readyState === WebSocket.OPEN)) &&
              sessionObj.engine === 'streaming-stt-tts' &&
              !sessionObj.dgDisabled
            ) {
              sessionObj.dgModelIndex = 0;
              closeDeepgramLiveStt();
              ensureDeepgramLiveStt();
            }
            if (sttLangChanged || keytermsChanged) {
              safeSend({
                type: 'stt_reconfigured',
                sttLanguage: sessionObj.dgLanguage,
                keytermCount: sessionObj.dgKeyterms.length,
              });
            }
            if (sessionObj.voiceProvider === 'cartesia' && sessionObj.cartesiaBridge) {
              sessionObj.cartesiaBridge.warmUp();
            } else if (
              sessionObj.voiceProvider === 'elevenlabs' &&
              sessionObj.voiceId &&
              sessionObj.elevenLabsBridge
            ) {
              sessionObj.elevenLabsBridge.warmUp(sessionObj.voiceId);
            } else if (
              sessionObj.deepgramAuraBridge &&
              (Date.now() < geminiTtsCooldownUntil || !process.env.GEMINI_API_KEY)
            ) {
              sessionObj.deepgramAuraBridge.warmUp(mapBaseVoiceToDeepgramAura(sessionObj.baseVoiceName).primary);
            }
            if (msg.engine && msg.engine !== sessionObj.engine) {
              sessionObj.engine = msg.engine;
              sessionObj.sentNotice = false;
              sessionObj.rvcConversionFailed = false;
              if (msg.engine === 'streaming-stt-tts') {
                closeRvcStream();
                ensureLiveStt();
              } else if (msg.engine === 'rvc-stream') {
                closeLiveStt();
                void ensureRvcStream();
              } else {
                closeLiveStt();
                closeRvcStream();
              }
            } else if (
              (voiceIdChanged || typeof msg.pitchShift === 'number' || typeof msg.f0Condition === 'boolean') &&
              sessionObj.engine === 'rvc-stream'
            ) {
              const voiceCheck = await resolveVerifiedVoiceForSession();
              if (!voiceCheck.ok) {
                triggerRvcFailClosed(voiceCheck.reason || 'Voice verification required.');
                return;
              }
              if (sessionObj.rvcWs?.readyState === WebSocket.OPEN) {
                sessionObj.rvcWorkerReady = false;
                sessionObj.rvcWs.send(
                  JSON.stringify({
                    type: 'config',
                    voiceId: sessionObj.voiceId || 'default',
                    referenceAudioUrl: sessionObj.rvcReferenceAudioUrl || undefined,
                    inputSampleRate: 16000,
                    outputFormat: 'mulaw_8000',
                    chunkMs: 40,
                    binaryAudio: true,
                    pitchShift: sessionObj.rvcPitchShift,
                    f0Condition: sessionObj.rvcF0Condition,
                  }),
                );
              } else {
                void ensureRvcStream();
              }
            }
            return;
          }

          if (msg.type === 'switch_engine' && msg.engine) {
            sessionObj.engine = msg.engine;
            sessionObj.sentNotice = false;
            sessionObj.rvcConversionFailed = false;
            if (msg.engine === 'streaming-stt-tts') {
              closeRvcStream();
              ensureLiveStt();
            } else if (msg.engine === 'rvc-stream') {
              closeLiveStt();
              void ensureRvcStream();
            } else {
              closeLiveStt();
              closeRvcStream();
            }
            safeSend({ type: 'engine_switched', engine: sessionObj.engine });
            return;
          }

          if (msg.type === 'barge_in') {
            sessionObj.synthesisEpoch += 1;
            sessionObj.ttsInFlightCount = 0;
            sessionObj.outboundEchoGuardUntil = 0;
            sessionObj.cartesiaBridge?.cancelActiveContext();
            sessionObj.elevenLabsBridge?.cancelActive();
            sessionObj.deepgramAuraBridge?.cancelActive();
            sessionObj.activeTtsAbort?.abort();
            sessionObj.activeTtsAbort = null;
            sessionObj.rvcPendingChunks = [];
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'barge_in' }));
            }
            const twilioStream = twilioLiveStreams.get(sessionObj.callSid);
            const bargeLaml = getLamlCallConfig(sessionObj.callSid);
            const bargeRec = liveCallStore.get(sessionObj.callSid);
            if (twilioStream?.bidirectional) {
              twilioStream.pacer.clear();
            } else if (
              bargeLaml &&
              (bargeRec?.provider === 'twilio' ||
                bargeRec?.provider === 'signalwire' ||
                sessionObj.callSid.startsWith('CA')) &&
              sessionObj.baseUrl
            ) {
              const carrierQs = bargeLaml.provider === 'signalwire' ? '?carrier=signalwire' : '';
              void fetch(
                `${bargeLaml.accountsBaseUrl}/Calls/${encodeURIComponent(sessionObj.callSid)}.json`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: bargeLaml.authHeader,
                    'Content-Type': 'application/x-www-form-urlencoded',
                  },
                  body: new URLSearchParams({
                    Url: `${sessionObj.baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(sessionObj.callSid)}${carrierQs}`,
                    Method: 'POST',
                  }),
                },
              ).catch(() => {});
            } else if (
              isPstnCallId(sessionObj.callSid) &&
              (bargeRec?.provider === 'telnyx' || (!bargeRec && !bargeLaml)) &&
              process.env.TELNYX_API_KEY
            ) {
              void fetch(
                `https://api.telnyx.com/v2/calls/${encodeURIComponent(sessionObj.callSid)}/actions/playback_stop`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({}),
                },
              ).catch(() => {});
            }
            safeSend({ type: 'barge_in_ack' });
            return;
          }

          if (msg.type === 'send_dtmf' && msg.text) {
            const resDtmf = await sendDtmfToLiveCall({
              providerCallId: sessionObj.callSid,
              digits: msg.text,
              baseUrl: sessionObj.baseUrl,
            });
            safeSend({ type: 'dtmf_sent', digits: resDtmf.digits, queued: Boolean(resDtmf.queued) });
            if (resDtmf.notice) {
              safeSend({ type: 'engine_notice', message: resDtmf.notice });
            }
            return;
          }

          if (msg.type === 'flush_phrase') {
            if (msg.text) {
              await flushTranscriptToVoice(msg.text);
              return;
            }
            if (
              sessionObj.engine === 'streaming-stt-tts' &&
              getDeepgramApiKey() &&
              !sessionObj.dgDisabled
            ) {
              if (sessionObj.dgFlushTimer) {
                clearTimeout(sessionObj.dgFlushTimer);
                sessionObj.dgFlushTimer = null;
              }
              const finalizedReady = Boolean(sessionObj.dgFinalBuffer.trim());
              const hasInterim = Boolean(sessionObj.latestInterimText.trim());
              if (
                !sessionObj.dgAudioSinceFlush &&
                !finalizedReady &&
                !hasInterim &&
                !sessionObj.dgFluxTurnActive
              ) {
                sessionObj.cartesiaBridge?.finishActiveContext();
                flushTwilioStreamTail(sessionObj.callSid);
                return;
              }
              if (finalizedReady && !hasInterim && !sessionObj.dgFluxTurnActive) {
                flushDeepgramBuffer(false);
                return;
              }
              sessionObj.dgFinalizePending = true;
              sessionObj.dgAudioSinceFlush = false;
              if (sessionObj.dgWs && sessionObj.dgWs.readyState === WebSocket.OPEN) {
                try {
                  if (sessionObj.dgTier === 'flux') {
                    if (sessionObj.dgFluxTurnActive || hasInterim) {
                      sessionObj.dgWs.send(JSON.stringify({ type: 'ForceEndTurn' }));
                    }
                  } else {
                    sessionObj.dgWs.send(JSON.stringify({ type: 'Finalize' }));
                  }
                } catch {
                  // ignore
                }
              }
              if (sessionObj.dgFinalWaitTimer) clearTimeout(sessionObj.dgFinalWaitTimer);
              sessionObj.dgFinalWaitTimer = setTimeout(() => {
                sessionObj.dgFinalWaitTimer = null;
                sessionObj.dgFinalizePending = false;
                const finalizedPart = sessionObj.dgFinalBuffer.trim();
                const interimPart = sanitizeTranscriptPhrase(sessionObj.latestInterimText);
                const fallbackText =
                  finalizedPart && interimPart
                    ? mergeTranscriptChunk(finalizedPart, interimPart)
                    : finalizedPart || interimPart;
                sessionObj.dgFinalBuffer = '';
                sessionObj.latestInterimText = '';
                sessionObj.dgTurnConsumedNorm = '';
                sessionObj.dgTurnLastTranscript = '';
                sessionObj.dgFluxTurnActive = false;
                sessionObj.dgEagerWarmSent = false;
                markFluxTurnSpoken(sessionObj.dgFluxTurnIndex);
                clearRawPcmBuffer();
                if (fallbackText) {
                  const norm = normalizeTranscriptWords(fallbackText);
                  if (
                    norm &&
                    norm === sessionObj.lastDeepgramSpokenNorm &&
                    Date.now() - sessionObj.lastDeepgramSpokenAt < 1200
                  ) {
                    sessionObj.cartesiaBridge?.finishActiveContext();
                    flushTwilioStreamTail(sessionObj.callSid);
                    safeSend({ type: 'interim_transcript', text: '' });
                    return;
                  }
                  if (norm) {
                    sessionObj.lastDeepgramSpokenNorm = norm;
                    sessionObj.lastDeepgramSpokenAt = Date.now();
                    sessionObj.dgWaitSpokenWords = norm.split(' ').filter(Boolean);
                    sessionObj.dgWaitSpokenAt = Date.now();
                  }
                  void flushTranscriptToVoice(fallbackText, { continueTurn: false });
                } else {
                  sessionObj.cartesiaBridge?.finishActiveContext();
                  flushTwilioStreamTail(sessionObj.callSid);
                  safeSend({ type: 'interim_transcript', text: '' });
                }
              }, 380);
              return;
            }

            const hadTurnAudio = sessionObj.turnAudioSent || Boolean(sessionObj.turnSpokenNorm);
            const alreadyComplete = sessionObj.seenTurnCompleteSinceAudio;
            const activeGemini = sessionObj.geminiSession;
            sessionObj.turnAudioSent = false;

            const hasFinalizedText = Boolean(sessionObj.pendingTextBuffer.trim());
            const hasPendingInterim = Boolean(sessionObj.latestInterimText.trim());
            const hasTerminalPunct = /[.!?]$/.test(sessionObj.pendingTextBuffer.trim());

            if (
              sessionObj.engine === 'streaming-stt-tts' &&
              activeGemini &&
              hadTurnAudio &&
              !alreadyComplete &&
              (!hasFinalizedText || hasPendingInterim || !hasTerminalPunct)
            ) {
              try {
                activeGemini.sendRealtimeInput({ audioStreamEnd: true });
              } catch {
                // ignore
              }
              sessionObj.pendingTurnReset = true;
              sessionObj.turnEndedAt = Date.now();
              if (sessionObj.flushTimer) {
                clearTimeout(sessionObj.flushTimer);
                sessionObj.flushTimer = null;
              }
              if (sessionObj.finalWaitTimer) clearTimeout(sessionObj.finalWaitTimer);
              sessionObj.finalWaitTimer = setTimeout(() => {
                sessionObj.finalWaitTimer = null;
                void flushTranscriptToVoice();
              }, 260);
              if (sessionObj.turnResetTimer) clearTimeout(sessionObj.turnResetTimer);
              sessionObj.turnResetTimer = setTimeout(() => {
                if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                  rotateGeminiLiveStt();
                }
              }, 1100);
              return;
            }

            const willResetTurn =
              sessionObj.engine === 'streaming-stt-tts' && Boolean(activeGemini) && hadTurnAudio;
            if (willResetTurn && !alreadyComplete) {
              sessionObj.pendingTurnReset = true;
              sessionObj.turnEndedAt = Date.now();
            }

            const flushPromise = flushTranscriptToVoice();

            if (willResetTurn && activeGemini) {
              if (alreadyComplete) {
                rotateGeminiLiveStt();
              } else {
                try {
                  activeGemini.sendRealtimeInput({ audioStreamEnd: true });
                } catch {
                  // ignore
                }
                if (sessionObj.turnResetTimer) clearTimeout(sessionObj.turnResetTimer);
                sessionObj.turnResetTimer = setTimeout(() => {
                  if (sessionObj.pendingTurnReset && !sessionObj.turnAudioSent) {
                    rotateGeminiLiveStt();
                  }
                }, 1100);
              }
            }
            await flushPromise;
            return;
          }

          if (msg.type === 'speak_text' && msg.text) {
            await flushTranscriptToVoice(msg.text);
            return;
          }

          if (msg.type === 'mic_pcm16' && msg.pcm16Base64 && sessionObj.engine === 'streaming-stt-tts') {
            handlePcm16Frame(Buffer.from(msg.pcm16Base64, 'base64'), 'mic_pcm16');
            return;
          }

          if (msg.type === 'rvc_pcm16' && msg.pcm16Base64 && sessionObj.engine === 'rvc-stream') {
            handlePcm16Frame(Buffer.from(msg.pcm16Base64, 'base64'), 'rvc_pcm16');
            return;
          }

          if (msg.type === 'rvc_flush' && sessionObj.engine === 'rvc-stream') {
            if (sessionObj.rvcConversionFailed) return;
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'flush' }));
            }
            flushTwilioStreamTail(sessionObj.callSid);
            return;
          }

          if (msg.type === 'rvc_soft_flush' && sessionObj.engine === 'rvc-stream') {
            if (sessionObj.rvcConversionFailed) return;
            if (sessionObj.rvcWs && sessionObj.rvcWs.readyState === WebSocket.OPEN) {
              sessionObj.rvcWs.send(JSON.stringify({ type: 'soft_flush' }));
            }
            return;
          }

          if (msg.type === 's2s_utterance' && msg.wavBase64) {
            sessionObj.lastMicAudioAt = Date.now();
            const wavBuf = Buffer.from(msg.wavBase64, 'base64');
            if (wavBuf.length < 400) return;

            const canUseElevenS2S =
              Boolean(process.env.ELEVENLABS_API_KEY) &&
              sessionObj.voiceProvider === 'elevenlabs' &&
              Boolean(sessionObj.voiceId && !sessionObj.voiceId.startsWith('gemini-'));

            if (canUseElevenS2S) {
              safeSend({ type: 'synthesizing', text: 'Direct speech-to-speech...' });
              sessionObj.ttsInFlightCount += 1;
              try {
                const resS2S = await streamElevenLabsSpeechToSpeech({
                  wavBuffer: wavBuf,
                  voiceId: sessionObj.voiceId,
                  callSid: sessionObj.callSid,
                  baseUrl: sessionObj.baseUrl,
                  browserWs: ws,
                  sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
                });
                const pacerRemainingMs = twilioLiveStreams.get(sessionObj.callSid)?.pacer.getRemainingMs() || 0;
                if (sessionObj.mode === 'pstn') {
                  markOutboundEchoGuard(sessionObj.callSid, Math.max(220, pacerRemainingMs + 220));
                }
                safeSend({
                  type: 'spoken',
                  text: '(Direct Speech-to-Speech)',
                  provider: 'elevenlabs-s2s',
                  estimatedCostCents: resS2S.estimatedCostCents,
                  audioDurationMs: resS2S.audioDurationMs,
                  pacerRemainingMs,
                });
              } finally {
                sessionObj.ttsInFlightCount = Math.max(0, sessionObj.ttsInFlightCount - 1);
              }
            } else {
              if (!sessionObj.sentNotice) {
                sessionObj.sentNotice = true;
                safeSend({
                  type: 'engine_notice',
                  message:
                    'Direct Speech-to-Speech uses ElevenLabs Voice Cloning (ELEVENLABS_API_KEY + clone in Voice Studio). Using your active cloned voice fallback automatically so you can still speak live.',
                });
              }
              const transcript = await transcribeAudioWithFallback('audio/wav', msg.wavBase64);
              if (transcript) {
                await flushTranscriptToVoice(transcript);
              }
            }
          }
        } catch (err) {
          console.warn('Browser live WS message error:', err);
          const formatted = formatFriendlyError(err, 'Live audio streaming error.');
          safeSend({ type: 'error', message: formatted.message });
        }
      });

      ws.on('close', () => {
        clearInterval(browserPingTimer);
        sessionObj.closed = true;
        sessionObj.synthesisEpoch += 1;
        sessionObj.cartesiaBridge?.close();
        sessionObj.elevenLabsBridge?.close();
        sessionObj.deepgramAuraBridge?.close();
        sessionObj.activeTtsAbort?.abort();
        sessionObj.activeTtsAbort = null;
        closeLiveStt();
        closeRvcStream();
        if (browserLiveSessions.get(callSid)?.ws === ws) {
          browserLiveSessions.delete(callSid);
        }
      });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`RelayTone server running on http://0.0.0.0:${port}`);
  });
}

startServer();
