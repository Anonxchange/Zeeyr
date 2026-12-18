import crypto from 'node:crypto';
import type { Express, RequestHandler, Response } from 'express';
import {
  requireWorkspaceAccess,
  type AuthedWorkspaceRequest,
} from './serverSecurity.ts';
import { getSupabaseAdmin } from './serverSupabase.ts';
import {
  computePhraseMatchScore,
  deletePrivateVoiceFiles,
  downloadPrivateVoiceFile,
  pickRandomVerificationSentence,
  uploadPrivateVoiceFile,
  verifySpeakerMatch,
  VOICE_CONSENT_STATEMENT,
} from './serverVoiceVerify.ts';

export function mapWorkspaceRow(w: Record<string, unknown>) {
  return {
    id: String(w.id || ''),
    name: String(w.name || 'Workspace'),
    ownerId: String(w.owner_id || ''),
    ownerName: String(w.owner_name || ''),
    approved: Boolean(w.approved),
    approvalStatus: String(w.approval_status || (w.approved ? 'approved' : 'pending')),
    phoneNumber: String(w.phone_number || ''),
    telephonyProvider: String(w.telephony_provider || 'signalwire'),
    voiceProvider: String(w.voice_provider || 'self-hosted'),
    voiceId: String(w.voice_id || ''),
    voiceName: String(w.voice_name || 'My Voice'),
    voiceStylePrompt: String(w.voice_style_prompt || 'Warm, grounded, conversational tone'),
    voiceTranscript: String(w.voice_transcript || ''),
    baseVoiceName: String(w.base_voice_name || 'Charon'),
    activeVoiceDocId: w.active_voice_doc_id ? String(w.active_voice_doc_id) : undefined,
    monthlyBudgetCents: Number(w.monthly_budget_cents ?? 5000),
    balanceCents: Number(w.balance_cents ?? 0),
    createdAt: w.created_at ? String(w.created_at) : undefined,
    updatedAt: w.updated_at ? String(w.updated_at) : undefined,
  };
}

export function mapMemberRow(m: Record<string, unknown>) {
  return {
    id: String(m.id || ''),
    uid: String(m.user_id || ''),
    workspaceId: String(m.workspace_id || ''),
    email: String(m.email || ''),
    displayName: String(m.display_name || ''),
    role: String(m.role || 'staff'),
    inviteId: m.invite_id ? String(m.invite_id) : undefined,
    active: Boolean(m.active),
    createdAt: m.created_at ? String(m.created_at) : undefined,
    updatedAt: m.updated_at ? String(m.updated_at) : undefined,
  };
}

export function mapVoiceRow(v: Record<string, unknown>) {
  return {
    id: String(v.id || ''),
    workspaceId: String(v.workspace_id || ''),
    ownerId: String(v.owner_id || v.created_by || ''),
    name: String(v.name || 'My Voice'),
    voiceProvider: String(v.voice_provider || 'self-hosted'),
    voiceId: String(v.voice_id || ''),
    stylePrompt: String(v.style_prompt || ''),
    transcript: String(v.transcript || ''),
    baseVoiceName: String(v.base_voice_name || 'Charon'),
    verificationStatus: String(v.verification_status || 'pending_verification'),
    verificationPhrase: v.verification_phrase ? String(v.verification_phrase) : undefined,
    speakerSimilarityScore:
      typeof v.speaker_similarity_score === 'number' ? v.speaker_similarity_score : undefined,
    consentAccepted: Boolean(v.consent_accepted),
    consentRecordedAt: v.consent_recorded_at ? String(v.consent_recorded_at) : undefined,
    hasSampleFile: Boolean(v.sample_storage_path),
    createdBy: String(v.created_by || ''),
    createdAt: v.created_at ? String(v.created_at) : undefined,
    updatedAt: v.updated_at ? String(v.updated_at) : undefined,
  };
}

export function mapContactRow(c: Record<string, unknown>) {
  return {
    id: String(c.id || ''),
    workspaceId: String(c.workspace_id || ''),
    name: String(c.name || ''),
    phone: String(c.phone || ''),
    company: String(c.company || ''),
    notes: String(c.notes || ''),
    createdBy: String(c.created_by || ''),
    createdAt: c.created_at ? String(c.created_at) : undefined,
    updatedAt: c.updated_at ? String(c.updated_at) : undefined,
  };
}

export function mapScriptRow(s: Record<string, unknown>) {
  return {
    id: String(s.id || ''),
    workspaceId: String(s.workspace_id || ''),
    title: String(s.title || ''),
    category: String(s.category || 'greeting'),
    text: String(s.text || ''),
    createdBy: String(s.created_by || ''),
    createdAt: s.created_at ? String(s.created_at) : undefined,
    updatedAt: s.updated_at ? String(s.updated_at) : undefined,
  };
}

export function mapNumberRow(n: Record<string, unknown>) {
  return {
    id: String(n.id || ''),
    workspaceId: String(n.workspace_id || ''),
    phoneNumber: String(n.phone_number || ''),
    friendlyName: String(n.friendly_name || ''),
    telephonyProvider: String(n.telephony_provider || 'signalwire'),
    providerNumberId: String(n.provider_number_id || ''),
    monthlyCostCents: Number(n.monthly_cost_cents ?? 0),
    status: String(n.status || 'active'),
    voiceEnabled: Boolean(n.voice_enabled),
    smsEnabled: Boolean(n.sms_enabled),
    purchasedBy: String(n.purchased_by || ''),
    createdAt: n.created_at ? String(n.created_at) : undefined,
    updatedAt: n.updated_at ? String(n.updated_at) : undefined,
  };
}

export function mapSmsRow(m: Record<string, unknown>) {
  return {
    id: String(m.id || ''),
    workspaceId: String(m.workspace_id || ''),
    contactPhone: String(m.contact_phone || ''),
    contactName: String(m.contact_name || ''),
    direction: String(m.direction || 'outbound'),
    body: String(m.body || ''),
    status: String(m.status || 'sent'),
    provider: String(m.provider || 'signalwire'),
    providerMessageId: String(m.provider_message_id || ''),
    costCents: Number(m.cost_cents ?? 0),
    handledByUid: String(m.handled_by_uid || ''),
    handledByName: String(m.handled_by_name || ''),
    createdAt: m.created_at ? String(m.created_at) : undefined,
    updatedAt: m.updated_at ? String(m.updated_at) : undefined,
  };
}

export function mapCallRow(c: Record<string, unknown>) {
  return {
    id: String(c.id || ''),
    workspaceId: String(c.workspace_id || ''),
    userId: String(c.user_id || c.staff_uid || ''),
    contactPhone: String(c.contact_phone || ''),
    contactName: String(c.contact_name || ''),
    direction: String(c.direction || 'outbound'),
    status: String(c.status || 'ringing'),
    voiceMode: String(c.voice_mode || 'cloned-live'),
    scriptText: String(c.script_text || ''),
    durationSec: Number(c.duration_sec ?? 0),
    telephonyProvider: String(c.telephony_provider || 'signalwire'),
    voiceProvider: String(c.voice_provider || 'self-hosted'),
    providerCallId: String(c.provider_call_id || ''),
    estimatedCostCents: Number(c.estimated_cost_cents ?? 0),
    staffUid: String(c.staff_uid || ''),
    staffName: String(c.staff_name || ''),
    createdAt: c.created_at ? String(c.created_at) : undefined,
    updatedAt: c.updated_at ? String(c.updated_at) : undefined,
  };
}

export function mapInviteRow(i: Record<string, unknown>) {
  return {
    id: String(i.id || ''),
    workspaceId: String(i.workspace_id || ''),
    email: String(i.email || ''),
    name: String(i.name || ''),
    role: String(i.role || 'staff'),
    token: String(i.token || ''),
    status: String(i.status || 'pending'),
    createdBy: String(i.created_by || ''),
    createdAt: i.created_at ? String(i.created_at) : undefined,
    updatedAt: i.updated_at ? String(i.updated_at) : undefined,
  };
}

function getWorkerHttpBaseUrl(): string {
  const wsUrl = (process.env.SEED_VC_WS_URL || process.env.RVC_WS_URL || '').trim();
  if (!wsUrl) return '';
  try {
    const parsed = new URL(wsUrl);
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    parsed.pathname = '';
    parsed.search = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

export function registerSupabaseDataRoutes(
  app: Express,
  requireAuth: RequestHandler,
  deps: {
    transcribeAudioWithFallback: (safeMime: string, audioBase64: string) => Promise<string>;
  },
) {
  app.get(
    '/api/workspace/data',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const wsId = req.workspace!.id;
        const userId = req.user!.uid;
        const isAdminOrOwner =
          req.workspaceMember!.role === 'owner' || req.workspaceMember!.role === 'admin';

        const [
          membersRes,
          contactsRes,
          scriptsRes,
          voicesRes,
          numbersRes,
          smsRes,
          callsRes,
          invitesRes,
        ] = await Promise.all([
          admin
            .from('workspace_members')
            .select('*')
            .eq('workspace_id', wsId)
            .order('created_at', { ascending: true })
            .limit(100),
          admin
            .from('contacts')
            .select('*')
            .eq('workspace_id', wsId)
            .order('created_at', { ascending: false })
            .limit(200),
          admin
            .from('voice_scripts')
            .select('*')
            .eq('workspace_id', wsId)
            .order('created_at', { ascending: false })
            .limit(100),
          // Only owner of a voice can see/use it
          admin
            .from('cloned_voices')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('owner_id', userId)
            .order('created_at', { ascending: false })
            .limit(50),
          admin
            .from('phone_numbers')
            .select('*')
            .eq('workspace_id', wsId)
            .order('created_at', { ascending: false })
            .limit(50),
          admin
            .from('sms_messages')
            .select('*')
            .eq('workspace_id', wsId)
            .order('created_at', { ascending: false })
            .limit(150),
          // Users only access their own calls
          admin
            .from('call_logs')
            .select('*')
            .eq('workspace_id', wsId)
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(150),
          isAdminOrOwner
            ? admin
                .from('staff_invites')
                .select('*')
                .eq('workspace_id', wsId)
                .order('created_at', { ascending: false })
                .limit(50)
            : Promise.resolve({ data: [] as Record<string, unknown>[], error: null }),
        ]);

        res.json({
          workspace: mapWorkspaceRow(req.workspace as unknown as Record<string, unknown>),
          currentMember: mapMemberRow(req.workspaceMember as unknown as Record<string, unknown>),
          members: (membersRes.data || []).map((m) => mapMemberRow(m as Record<string, unknown>)),
          contacts: (contactsRes.data || []).map((c) => mapContactRow(c as Record<string, unknown>)),
          scripts: (scriptsRes.data || []).map((s) => mapScriptRow(s as Record<string, unknown>)),
          clonedVoices: (voicesRes.data || []).map((v) => mapVoiceRow(v as Record<string, unknown>)),
          ownedNumbers: (numbersRes.data || []).map((n) => mapNumberRow(n as Record<string, unknown>)),
          smsMessages: (smsRes.data || []).map((m) => mapSmsRow(m as Record<string, unknown>)),
          callLogs: (callsRes.data || []).map((c) => mapCallRow(c as Record<string, unknown>)),
          invites: (invitesRes.data || []).map((i) => mapInviteRow(i as Record<string, unknown>)),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to load workspace data.',
        });
      }
    },
  );

  // Settings update (owner/admin + approved workspace)
  app.patch(
    '/api/workspace/settings',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as Record<string, unknown>;
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (typeof body.name === 'string' && body.name.trim()) {
          patch.name = body.name.trim().slice(0, 120);
        }
        if (typeof body.ownerName === 'string' && body.ownerName.trim()) {
          patch.owner_name = body.ownerName.trim().slice(0, 120);
        }
        if (
          typeof body.telephonyProvider === 'string' &&
          ['telnyx', 'twilio', 'signalwire', 'plivo'].includes(body.telephonyProvider)
        ) {
          patch.telephony_provider = body.telephonyProvider;
        }
        if (
          typeof body.voiceProvider === 'string' &&
          ['fish-audio', 'cartesia', 'elevenlabs', 'self-hosted', 'gemini-voice-design'].includes(
            body.voiceProvider,
          )
        ) {
          patch.voice_provider = body.voiceProvider;
        }
        if (typeof body.voiceStylePrompt === 'string') {
          patch.voice_style_prompt = body.voiceStylePrompt.slice(0, 1000);
        }
        if (
          typeof body.baseVoiceName === 'string' &&
          ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(body.baseVoiceName)
        ) {
          patch.base_voice_name = body.baseVoiceName;
        }
        if (typeof body.monthlyBudgetCents === 'number' && body.monthlyBudgetCents >= 0) {
          patch.monthly_budget_cents = Math.round(body.monthlyBudgetCents);
        }

        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('workspaces')
          .update(patch)
          .eq('id', req.workspace!.id)
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        res.json({ workspace: mapWorkspaceRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update settings.',
        });
      }
    },
  );

  // Contacts
  app.post(
    '/api/contacts',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          name?: string;
          phone?: string;
          company?: string;
          notes?: string;
        };
        const name = (body.name || '').trim().slice(0, 120);
        const phone = (body.phone || '').trim().slice(0, 32);
        if (!name || phone.length < 4) {
          res.status(400).json({ error: 'Contact name and valid phone number are required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('contacts')
          .insert({
            workspace_id: req.workspace!.id,
            name,
            phone,
            company: (body.company || '').trim().slice(0, 120),
            notes: (body.notes || '').trim().slice(0, 500),
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ contact: mapContactRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save contact.' });
      }
    },
  );

  app.delete(
    '/api/contacts/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('contacts')
          .delete()
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete contact.' });
      }
    },
  );

  // Voice Scripts
  app.post(
    '/api/scripts',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { title?: string; category?: string; text?: string };
        const title = (body.title || '').trim().slice(0, 120);
        const text = (body.text || '').trim().slice(0, 1000);
        const category = ['greeting', 'appointment', 'follow-up', 'billing', 'support'].includes(
          String(body.category || ''),
        )
          ? String(body.category)
          : 'greeting';

        if (!title || !text) {
          res.status(400).json({ error: 'Script title and text are required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('voice_scripts')
          .insert({
            workspace_id: req.workspace!.id,
            title,
            category,
            text,
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ script: mapScriptRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to save script.' });
      }
    },
  );

  app.delete(
    '/api/scripts/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('voice_scripts')
          .delete()
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete script.' });
      }
    },
  );

  // Staff Invites & Member Suspension (Owner/Admin only)
  app.post(
    '/api/staff/invite',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { email?: string; name?: string; role?: string };
        const email = (body.email || '').trim().toLowerCase();
        const name = (body.name || '').trim().slice(0, 120);
        const role = body.role === 'admin' ? 'admin' : 'staff';
        if (!email || !email.includes('@')) {
          res.status(400).json({ error: 'Valid staff email is required.' });
          return;
        }
        const token = crypto.randomBytes(16).toString('hex');
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('staff_invites')
          .insert({
            workspace_id: req.workspace!.id,
            email,
            name: name || email.split('@')[0],
            role,
            token,
            status: 'pending',
            created_by: req.user!.uid,
          })
          .select('*')
          .single();
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ invite: mapInviteRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create invite.' });
      }
    },
  );

  app.post(
    '/api/staff/invites/:id/revoke',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('staff_invites')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to revoke invite.' });
      }
    },
  );

  app.patch(
    '/api/staff/members/:id/active',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const active = Boolean((req.body as { active?: unknown })?.active);
        const admin = getSupabaseAdmin();
        const { data: target } = await admin
          .from('workspace_members')
          .select('id,user_id,role')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();
        if (!target) {
          res.status(404).json({ error: 'Workspace member not found.' });
          return;
        }
        if (target.user_id === req.user!.uid || target.role === 'owner') {
          res.status(400).json({ error: 'Cannot suspend the workspace owner or yourself.' });
          return;
        }
        const { error } = await admin
          .from('workspace_members')
          .update({ active, updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update member.' });
      }
    },
  );

  // Number selection & release (owner/admin + approved workspace, server-written)
  app.post(
    '/api/numbers/select',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as { phoneNumber?: string; provider?: string };
        const phoneNumber = (body.phoneNumber || '').trim();
        if (!phoneNumber) {
          res.status(400).json({ error: 'phoneNumber is required.' });
          return;
        }
        const patch: Record<string, unknown> = {
          phone_number: phoneNumber,
          updated_at: new Date().toISOString(),
        };
        if (
          body.provider &&
          ['telnyx', 'twilio', 'signalwire', 'plivo'].includes(body.provider)
        ) {
          patch.telephony_provider = body.provider;
        }
        const admin = getSupabaseAdmin();
        const { error } = await admin
          .from('workspaces')
          .update(patch)
          .eq('id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to select number.' });
      }
    },
  );

  app.post(
    '/api/numbers/:id/release',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: numRow } = await admin
          .from('phone_numbers')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!numRow) {
          res.status(404).json({ error: 'Phone number record not found.' });
          return;
        }

        const { error } = await admin
          .from('phone_numbers')
          .update({ status: 'released', updated_at: new Date().toISOString() })
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id);
        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        if (req.workspace!.phone_number === numRow.phone_number) {
          await admin
            .from('workspaces')
            .update({ phone_number: '', updated_at: new Date().toISOString() })
            .eq('id', req.workspace!.id);
        }
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to release number.' });
      }
    },
  );

  // Phase 4: Voice Upload, Random Sentence Challenge, Speaker Verification, Consent, Owner-only Selection, and Delete
  app.post(
    '/api/voice/upload-sample',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          audioBase64?: string;
          mimeType?: string;
          voiceName?: string;
          baseVoiceName?: string;
          stylePrompt?: string;
        };

        if (!body.audioBase64 || typeof body.audioBase64 !== 'string') {
          res.status(400).json({ error: 'Audio sample is required.' });
          return;
        }
        const audioBuffer = Buffer.from(body.audioBase64, 'base64');
        if (audioBuffer.length < 1000 || audioBuffer.length > 10 * 1024 * 1024) {
          res.status(400).json({ error: 'Audio sample must be between 1 KB and 10 MB.' });
          return;
        }

        const safeMime = (body.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
        const voiceName = (body.voiceName || '').trim().slice(0, 80) || 'My Verified Voice';
        const baseVoiceName = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(
          String(body.baseVoiceName || ''),
        )
          ? String(body.baseVoiceName)
          : 'Charon';

        const voiceUuid = crypto.randomUUID();
        const sampleStoragePath = await uploadPrivateVoiceFile({
          userId: req.user!.uid,
          voiceId: voiceUuid,
          kind: 'sample',
          buffer: audioBuffer,
          mimeType: safeMime,
        });

        let transcript = '';
        try {
          transcript = (await deps.transcribeAudioWithFallback(safeMime, body.audioBase64)).slice(
            0,
            1800,
          );
        } catch {
          // optional transcript preview
        }

        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('cloned_voices')
          .insert({
            id: voiceUuid,
            workspace_id: req.workspace!.id,
            owner_id: req.user!.uid,
            name: voiceName,
            voice_provider: 'self-hosted',
            voice_id: voiceUuid,
            style_prompt:
              (body.stylePrompt || '').trim().slice(0, 900) ||
              'Natural zero-shot verified speaker voice',
            transcript,
            base_voice_name: baseVoiceName,
            sample_storage_path: sampleStoragePath,
            verification_status: 'pending_verification',
            consent_accepted: false,
            created_by: req.user!.uid,
          })
          .select('*')
          .single();

        if (error) {
          await deletePrivateVoiceFiles([sampleStoragePath]).catch(() => {});
          res.status(400).json({ error: error.message });
          return;
        }

        res.json({ voice: mapVoiceRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to upload voice sample.',
        });
      }
    },
  );

  app.post(
    '/api/voice/:id/challenge',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of this voice can verify it.' });
          return;
        }
        if (!voice.sample_storage_path) {
          res.status(400).json({ error: 'Upload a voice sample before verifying.' });
          return;
        }

        const phrase = pickRandomVerificationSentence();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

        const { data: challenge, error } = await admin
          .from('voice_verification_challenges')
          .insert({
            voice_id: voice.id,
            workspace_id: req.workspace!.id,
            user_id: req.user!.uid,
            phrase,
            expires_at: expiresAt,
          })
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        await admin
          .from('cloned_voices')
          .update({
            verification_phrase: phrase,
            updated_at: new Date().toISOString(),
          })
          .eq('id', voice.id);

        res.json({
          challengeId: challenge.id,
          phrase,
          expiresAt,
          consentStatement: VOICE_CONSENT_STATEMENT,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Could not create verification challenge.',
        });
      }
    },
  );

  app.post(
    '/api/voice/:id/verify',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          challengeId?: string;
          audioBase64?: string;
          mimeType?: string;
          consentAccepted?: boolean;
        };

        if (!body.consentAccepted) {
          res.status(400).json({ error: 'You must accept the voice consent statement before verification.' });
          return;
        }
        if (!body.challengeId || !body.audioBase64) {
          res.status(400).json({ error: 'challengeId and live verification audio are required.' });
          return;
        }

        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of this voice can verify it.' });
          return;
        }
        if (!voice.sample_storage_path) {
          res.status(400).json({ error: 'Uploaded voice sample is missing from storage.' });
          return;
        }

        const { data: challenge } = await admin
          .from('voice_verification_challenges')
          .select('*')
          .eq('id', body.challengeId)
          .eq('voice_id', voice.id)
          .eq('user_id', req.user!.uid)
          .single();

        if (!challenge || challenge.used_at || new Date(challenge.expires_at).getTime() < Date.now()) {
          res.status(400).json({ error: 'Verification sentence expired. Request a fresh sentence and try again.' });
          return;
        }

        const liveBuffer = Buffer.from(body.audioBase64, 'base64');
        if (liveBuffer.length < 1000 || liveBuffer.length > 10 * 1024 * 1024) {
          res.status(400).json({ error: 'Live verification recording is invalid or too short.' });
          return;
        }

        const liveMime = (body.mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
        const verificationStoragePath = await uploadPrivateVoiceFile({
          userId: req.user!.uid,
          voiceId: voice.id,
          kind: 'verification',
          buffer: liveBuffer,
          mimeType: liveMime,
        });

        await admin
          .from('voice_verification_challenges')
          .update({ used_at: new Date().toISOString() })
          .eq('id', challenge.id);

        // 1. Check live spoken sentence matches issued challenge
        const spokenTranscript = await deps
          .transcribeAudioWithFallback(liveMime, body.audioBase64)
          .catch(() => '');
        const phraseScore = computePhraseMatchScore(challenge.phrase, spokenTranscript);
        if (spokenTranscript && phraseScore < 0.5) {
          await admin
            .from('cloned_voices')
            .update({
              verification_storage_path: verificationStoragePath,
              verification_status: 'rejected',
              updated_at: new Date().toISOString(),
            })
            .eq('id', voice.id);
          res.status(422).json({
            error: `Spoken sentence did not match the prompt ("${challenge.phrase}"). Please read the exact sentence clearly.`,
            spokenTranscript,
            phraseScore,
          });
          return;
        }

        // 2. Compare sample speaker against live recording
        const sampleBuffer = await downloadPrivateVoiceFile(voice.sample_storage_path);
        const sampleExt = String(voice.sample_storage_path).split('.').pop() || 'webm';
        const sampleMime =
          sampleExt === 'wav'
            ? 'audio/wav'
            : sampleExt === 'mp3'
              ? 'audio/mpeg'
              : sampleExt === 'ogg'
                ? 'audio/ogg'
                : 'audio/webm';

        const speakerCheck = await verifySpeakerMatch({
          sampleBuffer,
          sampleMime,
          liveBuffer,
          liveMime,
          workerHttpUrl: getWorkerHttpBaseUrl() || undefined,
          workerApiKey: (process.env.SEED_VC_API_KEY || process.env.RVC_API_KEY || '').trim() || undefined,
          geminiApiKey: (process.env.GEMINI_API_KEY || '').trim() || undefined,
        });

        if (!speakerCheck.matched) {
          await admin
            .from('cloned_voices')
            .update({
              verification_storage_path: verificationStoragePath,
              speaker_similarity_score: speakerCheck.score,
              verification_status: 'rejected',
              updated_at: new Date().toISOString(),
            })
            .eq('id', voice.id);

          res.status(422).json({
            error:
              speakerCheck.reason ||
              'Speaker verification failed: the live recording did not match the uploaded voice sample.',
            speakerSimilarityScore: speakerCheck.score,
            method: speakerCheck.method,
          });
          return;
        }

        // 3. Server-only write: mark verified + store consent record
        const clientIp = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
        const { data: updated, error: updateErr } = await admin
          .from('cloned_voices')
          .update({
            verification_storage_path: verificationStoragePath,
            verification_phrase: challenge.phrase,
            speaker_similarity_score: speakerCheck.score,
            verification_status: 'verified',
            consent_accepted: true,
            consent_text: VOICE_CONSENT_STATEMENT,
            consent_recorded_at: new Date().toISOString(),
            consent_ip: clientIp || null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', voice.id)
          .select('*')
          .single();

        if (updateErr) {
          res.status(400).json({ error: updateErr.message });
          return;
        }

        res.json({
          voice: mapVoiceRow(updated as Record<string, unknown>),
          speakerSimilarityScore: speakerCheck.score,
          method: speakerCheck.method,
          phraseScore,
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Voice verification failed.',
        });
      }
    },
  );

  app.post(
    '/api/voice/:id/select',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of a voice can select or use it.' });
          return;
        }
        if (voice.verification_status !== 'verified' || !voice.consent_accepted) {
          res.status(403).json({
            error:
              'This voice must pass live speaker verification and have recorded consent before it can be selected.',
          });
          return;
        }

        const { data: wsUpdated, error } = await admin
          .from('workspaces')
          .update({
            active_voice_doc_id: voice.id,
            voice_provider: voice.voice_provider || 'self-hosted',
            voice_id: voice.voice_id || voice.id,
            voice_name: voice.name,
            voice_style_prompt: voice.style_prompt || '',
            voice_transcript: voice.transcript || '',
            base_voice_name: voice.base_voice_name || 'Charon',
            updated_at: new Date().toISOString(),
          })
          .eq('id', req.workspace!.id)
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }

        res.json({
          workspace: mapWorkspaceRow(wsUpdated as Record<string, unknown>),
          voice: mapVoiceRow(voice as Record<string, unknown>),
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to select voice.',
        });
      }
    },
  );

  app.delete(
    '/api/voice/:id',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const admin = getSupabaseAdmin();
        const { data: voice } = await admin
          .from('cloned_voices')
          .select('*')
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .single();

        if (!voice) {
          res.status(404).json({ error: 'Voice not found.' });
          return;
        }
        if (voice.owner_id !== req.user!.uid) {
          res.status(403).json({ error: 'Only the owner of this voice can delete it.' });
          return;
        }

        await deletePrivateVoiceFiles([
          voice.sample_storage_path,
          voice.verification_storage_path,
        ]);

        const { error: delErr } = await admin
          .from('cloned_voices')
          .delete()
          .eq('id', voice.id)
          .eq('owner_id', req.user!.uid);

        if (delErr) {
          res.status(400).json({ error: delErr.message });
          return;
        }

        if (req.workspace!.active_voice_doc_id === voice.id) {
          await admin
            .from('workspaces')
            .update({
              active_voice_doc_id: null,
              voice_id: '',
              voice_name: 'No Voice Selected',
              updated_at: new Date().toISOString(),
            })
            .eq('id', req.workspace!.id);
        }

        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to delete voice and its files.',
        });
      }
    },
  );

  app.post(
    '/api/numbers/import',
    requireAuth,
    requireWorkspaceAccess({ roles: ['owner', 'admin'], requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          phoneNumber?: string;
          friendlyName?: string;
          provider?: string;
          providerNumberId?: string;
          monthlyCostCents?: number;
          voiceEnabled?: boolean;
          smsEnabled?: boolean;
        };
        const phoneNumber = (body.phoneNumber || '').trim();
        const provider = ['telnyx', 'twilio', 'signalwire'].includes(String(body.provider || ''))
          ? String(body.provider)
          : 'signalwire';
        if (!phoneNumber) {
          res.status(400).json({ error: 'phoneNumber is required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data: existing } = await admin
          .from('phone_numbers')
          .select('id')
          .eq('workspace_id', req.workspace!.id)
          .eq('phone_number', phoneNumber)
          .limit(1);

        let numberRecord;
        if (existing?.length) {
          const { data: updated, error } = await admin
            .from('phone_numbers')
            .update({
              status: 'active',
              friendly_name: (body.friendlyName || phoneNumber).trim().slice(0, 80),
              telephony_provider: provider,
              provider_number_id: String(body.providerNumberId || ''),
              voice_enabled: body.voiceEnabled !== false,
              sms_enabled: body.smsEnabled !== false,
              updated_at: new Date().toISOString(),
            })
            .eq('id', existing[0].id)
            .select('*')
            .single();
          if (error) {
            res.status(400).json({ error: error.message });
            return;
          }
          numberRecord = updated;
        } else {
          const { data: inserted, error } = await admin
            .from('phone_numbers')
            .insert({
              workspace_id: req.workspace!.id,
              phone_number: phoneNumber,
              friendly_name: (body.friendlyName || phoneNumber).trim().slice(0, 80),
              telephony_provider: provider,
              provider_number_id: String(body.providerNumberId || ''),
              monthly_cost_cents:
                typeof body.monthlyCostCents === 'number' && body.monthlyCostCents >= 0
                  ? Math.round(body.monthlyCostCents)
                  : provider === 'signalwire'
                    ? 85
                    : provider === 'telnyx'
                      ? 100
                      : 115,
              status: 'active',
              voice_enabled: body.voiceEnabled !== false,
              sms_enabled: body.smsEnabled !== false,
              purchased_by: req.user!.uid,
            })
            .select('*')
            .single();
          if (error) {
            res.status(400).json({ error: error.message });
            return;
          }
          numberRecord = inserted;
        }

        await admin
          .from('workspaces')
          .update({
            phone_number: phoneNumber,
            telephony_provider: provider,
            updated_at: new Date().toISOString(),
          })
          .eq('id', req.workspace!.id);

        res.json({ ok: true, number: mapNumberRow(numberRecord as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to import carrier number.',
        });
      }
    },
  );

  app.post(
    '/api/sms/test-inbound',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: true }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          contactPhone?: string;
          contactName?: string;
          messageBody?: string;
          provider?: string;
        };
        const contactPhone = (body.contactPhone || '+15553904821').trim().slice(0, 32);
        const text = (body.messageBody || '').trim().slice(0, 1600);
        if (!text) {
          res.status(400).json({ error: 'messageBody is required.' });
          return;
        }
        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('sms_messages')
          .insert({
            workspace_id: req.workspace!.id,
            contact_phone: contactPhone,
            contact_name: (body.contactName || contactPhone).trim().slice(0, 120),
            direction: 'inbound',
            body: text,
            status: 'received',
            provider: body.provider || 'local-sim',
            provider_message_id: `sim_${Date.now()}`,
            cost_cents: 0,
            handled_by_uid: req.user!.uid,
            handled_by_name: req.workspaceMember!.display_name || req.user!.displayName || req.user!.email,
          })
          .select('*')
          .single();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, sms: mapSmsRow(data as Record<string, unknown>) });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to simulate inbound SMS.',
        });
      }
    },
  );

  app.patch(
    '/api/calls/:id/telemetry',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const body = req.body as {
          scriptText?: string;
          durationSec?: number;
          estimatedCostCents?: number;
          status?: string;
        };
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (typeof body.scriptText === 'string') {
          patch.script_text = body.scriptText.slice(0, 2000);
        }
        if (typeof body.durationSec === 'number' && body.durationSec >= 0) {
          patch.duration_sec = Math.round(body.durationSec);
        }
        if (typeof body.estimatedCostCents === 'number' && body.estimatedCostCents >= 0) {
          patch.estimated_cost_cents = Number(body.estimatedCostCents.toFixed(3));
        }
        if (
          typeof body.status === 'string' &&
          ['ringing', 'active', 'completed', 'failed', 'local-preview'].includes(body.status)
        ) {
          patch.status = body.status;
        }

        const admin = getSupabaseAdmin();
        const { data, error } = await admin
          .from('call_logs')
          .update(patch)
          .eq('id', req.params.id)
          .eq('workspace_id', req.workspace!.id)
          .eq('user_id', req.user!.uid)
          .select('*')
          .maybeSingle();

        if (error) {
          res.status(400).json({ error: error.message });
          return;
        }
        res.json({ ok: true, call: data ? mapCallRow(data as Record<string, unknown>) : null });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to update call telemetry.',
        });
      }
    },
  );

  app.post(
    '/api/workspace/seed-samples',
    requireAuth,
    requireWorkspaceAccess({ requireApproved: false }),
    async (req: AuthedWorkspaceRequest, res: Response) => {
      try {
        const wsId = req.workspace!.id;
        const uid = req.user!.uid;
        const admin = getSupabaseAdmin();

        await admin.from('contacts').insert([
          {
            workspace_id: wsId,
            name: 'Marcus Vance',
            phone: '+15552104821',
            company: 'Vance Plumbing & HVAC',
            notes: 'Requested Friday morning quote follow-up.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            name: 'Elena Rostova',
            phone: '+15553904821',
            company: 'Rostova Dental Care',
            notes: 'Appointment reminder preference: text or afternoon call.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            name: 'Devon Brooks',
            phone: '+15558149203',
            company: 'Brooks Auto Glass',
            notes: 'VIP fleet account — verify invoice #402.',
            created_by: uid,
          },
        ]);

        await admin.from('voice_scripts').insert([
          {
            workspace_id: wsId,
            title: 'Warm Appointment Reminder',
            category: 'appointment',
            text: 'Hi there, this is a quick reminder about your appointment tomorrow at 10 AM. Reply YES to confirm or call us back if you need to reschedule.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Missed Call Follow-Up',
            category: 'follow-up',
            text: "Sorry I missed your call a moment ago! I'm available now if you'd like to finish going over your project details.",
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Hold On One Second',
            category: 'greeting',
            text: 'Hi, thanks for holding for just a moment — let me pull up your file right now.',
            created_by: uid,
          },
          {
            workspace_id: wsId,
            title: 'Invoice & Payment Check-In',
            category: 'billing',
            text: "Hi, calling to confirm everything looks good with this week's invoice. Feel free to send any questions anytime.",
            created_by: uid,
          },
        ]);

        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to seed sample workspace records.',
        });
      }
    },
  );
}
