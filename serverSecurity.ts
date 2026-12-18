import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getSupabaseAdmin, type VerifiedSupabaseUser } from './serverSupabase.ts';

export type WorkspaceRole = 'owner' | 'admin' | 'staff';

export interface WorkspaceRow {
  id: string;
  name: string;
  owner_id: string;
  owner_name: string;
  approved: boolean;
  approval_status: 'pending' | 'approved' | 'suspended';
  phone_number: string;
  telephony_provider: string;
  voice_provider: string;
  voice_id: string;
  voice_name: string;
  voice_style_prompt: string;
  voice_transcript: string;
  base_voice_name: string;
  active_voice_doc_id: string | null;
  monthly_budget_cents: number;
  balance_cents: number;
}

export interface WorkspaceMemberRow {
  id: string;
  workspace_id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: WorkspaceRole;
  active: boolean;
}

export interface AuthedWorkspaceRequest extends Request {
  user?: VerifiedSupabaseUser;
  accessToken?: string;
  workspaceMember?: WorkspaceMemberRow;
  workspace?: WorkspaceRow;
  rawBody?: string;
}

export async function loadUserWorkspaceContext(userId: string): Promise<{
  member: WorkspaceMemberRow | null;
  workspace: WorkspaceRow | null;
}> {
  const admin = getSupabaseAdmin();
  const { data: members, error: memErr } = await admin
    .from('workspace_members')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: true })
    .limit(1);

  if (memErr || !members?.length) {
    return { member: null, workspace: null };
  }

  const member = members[0] as WorkspaceMemberRow;
  const { data: wsRows, error: wsErr } = await admin
    .from('workspaces')
    .select('*')
    .eq('id', member.workspace_id)
    .limit(1);

  if (wsErr || !wsRows?.length) {
    return { member, workspace: null };
  }

  return { member, workspace: wsRows[0] as WorkspaceRow };
}

export function requireWorkspaceAccess(options: {
  roles?: WorkspaceRole[];
  requireApproved?: boolean;
} = {}) {
  const { roles, requireApproved = true } = options;

  return async (req: AuthedWorkspaceRequest, res: Response, next: NextFunction) => {
    if (!req.user?.uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const { member, workspace } = await loadUserWorkspaceContext(req.user.uid);
      if (!member || !workspace) {
        res.status(403).json({ error: 'No active workspace membership found for your account.' });
        return;
      }

      if (!member.active) {
        res.status(403).json({ error: 'Your workspace membership is suspended.' });
        return;
      }

      if (roles && roles.length > 0 && !roles.includes(member.role)) {
        res.status(403).json({
          error: `This action requires ${roles.join(' or ')} role in the workspace.`,
        });
        return;
      }

      if (requireApproved && (!workspace.approved || workspace.approval_status !== 'approved')) {
        res.status(403).json({
          error:
            workspace.approval_status === 'suspended'
              ? 'This workspace has been suspended.'
              : 'Workspace approval is pending before placing calls, sending SMS, buying numbers, or changing settings.',
          approvalRequired: true,
          workspaceId: workspace.id,
        });
        return;
      }

      req.workspaceMember = member;
      req.workspace = workspace;
      next();
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Workspace authorization check failed.',
      });
    }
  };
}

export async function verifyUserOwnsCall(params: {
  userId: string;
  workspaceId: string;
  providerCallId: string;
  inMemoryOwnerId?: string;
}): Promise<boolean> {
  const { userId, workspaceId, providerCallId, inMemoryOwnerId } = params;
  if (!providerCallId || !userId || !workspaceId) return false;
  if (inMemoryOwnerId) {
    return inMemoryOwnerId === userId;
  }

  const admin = getSupabaseAdmin();
  const { data } = await admin
    .from('call_logs')
    .select('id,user_id,workspace_id')
    .eq('provider_call_id', providerCallId)
    .eq('workspace_id', workspaceId)
    .limit(1);

  if (!data?.length) return false;
  return data[0].user_id === userId;
}

function getMediaSigningSecret(): string {
  return (
    process.env.MEDIA_STREAM_SECRET ||
    process.env.CLIP_SIGNING_SECRET ||
    process.env.SEED_VC_API_KEY ||
    process.env.SIGNALWIRE_API_TOKEN ||
    process.env.TWILIO_AUTH_TOKEN ||
    process.env.TELNYX_API_KEY ||
    'kall-media-stream-fallback-secret'
  );
}

export function signMediaStreamToken(
  callSid: string,
  carrier: 'twilio' | 'signalwire' | 'telnyx',
  ttlMs = 4 * 60 * 60 * 1000,
): string {
  const exp = Date.now() + ttlMs;
  const payload = Buffer.from(
    JSON.stringify({ c: callSid, p: carrier, e: exp }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getMediaSigningSecret())
    .update(payload)
    .digest('base64url')
    .slice(0, 24);
  return `${payload}.${sig}`;
}

export function verifyMediaStreamToken(
  token: string,
  expectedCarrier?: 'twilio' | 'signalwire' | 'telnyx',
): { callSid: string; carrier: 'twilio' | 'signalwire' | 'telnyx' } | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto
    .createHmac('sha256', getMediaSigningSecret())
    .update(payload)
    .digest('base64url')
    .slice(0, 24);

  if (sig.length !== expectedSig.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      c?: string;
      p?: 'twilio' | 'signalwire' | 'telnyx';
      e?: number;
    };
    if (!parsed?.c || !parsed?.p || !parsed?.e || Date.now() > parsed.e) {
      return null;
    }
    if (expectedCarrier && parsed.p !== expectedCarrier) {
      // Compatibility stream endpoint serves both twilio and signalwire
      if (!(expectedCarrier === 'twilio' && parsed.p === 'signalwire')) {
        return null;
      }
    }
    return { callSid: parsed.c, carrier: parsed.p };
  } catch {
    return null;
  }
}

function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

function buildCompatibilityPayloadUrlAndParams(
  fullUrl: string,
  params: Record<string, unknown>,
): string {
  const keys = Object.keys(params).sort();
  let data = fullUrl;
  for (const key of keys) {
    const val = params[key];
    data += key + (val === undefined || val === null ? '' : String(val));
  }
  return data;
}

export function verifyCarrierWebhookSignature(
  req: AuthedWorkspaceRequest,
  carrier: 'signalwire' | 'twilio',
  baseUrl: string,
): { ok: boolean; reason?: string } {
  const swSigningKey = (
    process.env.SIGNALWIRE_WEBHOOK_SIGNING_KEY ||
    process.env.SIGNALWIRE_API_TOKEN ||
    ''
  ).trim();
  const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const sharedSecret = (process.env.WEBHOOK_SECRET || '').trim();

  if (sharedSecret && req.headers['x-webhook-secret'] === sharedSecret) {
    return { ok: true };
  }

  const key = carrier === 'signalwire' ? swSigningKey || twilioAuthToken : twilioAuthToken;
  if (!key) {
    // Allow if neither signing token nor WEBHOOK_SECRET is configured, unless in strict production mode
    if (process.env.REQUIRE_WEBHOOK_SIGNATURES === 'true') {
      return { ok: false, reason: 'Webhook signing key is not configured.' };
    }
    return { ok: true };
  }

  const sigHeader = String(
    req.headers['x-signalwire-signature'] || req.headers['x-twilio-signature'] || '',
  ).trim();
  if (!sigHeader) {
    return { ok: false, reason: 'Missing SignalWire/Twilio signature header.' };
  }

  const fullUrl = `${baseUrl}${req.originalUrl}`;
  const bodyObj =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  // 1. Standard Compatibility API HMAC-SHA1(url + sortedParams) base64
  const compatData = buildCompatibilityPayloadUrlAndParams(fullUrl, bodyObj);
  const compatDigestB64 = crypto.createHmac('sha1', key).update(compatData).digest('base64');
  if (safeTimingEqual(sigHeader, compatDigestB64)) {
    return { ok: true };
  }

  // 2. Also test without query string in case proxy/carrier signed base path or rawBody
  const rawBody = req.rawBody || '';
  if (rawBody) {
    const rawHmacSha1B64 = crypto.createHmac('sha1', key).update(rawBody).digest('base64');
    const rawHmacSha1Hex = crypto.createHmac('sha1', key).update(rawBody).digest('hex');
    const urlRawHmacSha1B64 = crypto
      .createHmac('sha1', key)
      .update(fullUrl + rawBody)
      .digest('base64');
    const rawHmacSha256Hex = crypto.createHmac('sha256', key).update(rawBody).digest('hex');
    const rawHmacSha256B64 = crypto.createHmac('sha256', key).update(rawBody).digest('base64');

    if (
      safeTimingEqual(sigHeader, rawHmacSha1B64) ||
      safeTimingEqual(sigHeader, rawHmacSha1Hex) ||
      safeTimingEqual(sigHeader, urlRawHmacSha1B64) ||
      safeTimingEqual(sigHeader, rawHmacSha256Hex) ||
      safeTimingEqual(sigHeader, rawHmacSha256B64)
    ) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'Invalid SignalWire/Twilio webhook signature.' };
}
