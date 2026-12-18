import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Phone,
  PhoneIncoming,
  PhoneOff,
  MessageSquare,
  Mic,
  CreditCard,
  Users,
  Shield,
  SlidersHorizontal,
  LogOut,
  Menu,
  X,
  Sparkles,
  AlertTriangle,
} from 'lucide-react';
import { formatCallServerLabel } from './utils/serverLabels';
import {
  getSupabaseAccessToken,
  isSupabaseConfigured,
  mapSupabaseSessionUser,
  signInWithEmail,
  signInWithGoogle,
  signOutSupabase,
  signUpWithEmail,
  supabase,
  type AuthUser,
} from './supabase';
import type {
  ActiveTab,
  BaseVoiceName,
  CallLog,
  CallStatusEvent,
  CarrierBalanceSnapshot,
  ClonedVoice,
  Contact,
  IncomingCallEvent,
  OwnedPhoneNumber,
  ProviderStatus,
  SelectableTelephonyCarrier,
  SmsMessage,
  StaffInvite,
  VoiceScript,
  WorkspaceConfig,
  WorkspaceMember,
} from './types';
import { DialerPanel } from './components/DialerPanel';
import { SmsInboxPanel } from './components/SmsInboxPanel';
import { VoiceStudioPanel } from './components/VoiceStudioPanel';
import { NumbersBalancePanel } from './components/NumbersBalancePanel';
import { ContactsPanel } from './components/ContactsPanel';
import { StaffPanel } from './components/StaffPanel';
import { StackCostPanel } from './components/StackCostPanel';
import { readJsonResponse } from './utils/http';
import { playHangupTone, startInboundRingtone, unlockAudio } from './utils/ringtone';

function normalizePhoneDigits(phone?: string): string {
  return (phone || '').replace(/\D/g, '');
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [accessState, setAccessState] = useState<
    'checking' | 'granted' | 'onboarding' | 'migrations_needed' | 'denied'
  >('checking');
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('');
  const [currentMember, setCurrentMember] = useState<WorkspaceMember | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');
  const [authMode, setAuthMode] = useState<'signin' | 'signup'>('signin');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authName, setAuthName] = useState('');
  const [onboardingError, setOnboardingError] = useState('');
  const [onboardingWorkspaceName, setOnboardingWorkspaceName] = useState('');
  const [onboardingInviteToken, setOnboardingInviteToken] = useState('');
  const [submittingOnboarding, setSubmittingOnboarding] = useState(false);
  const [migrationMissing, setMigrationMissing] = useState<string[]>([]);
  const [migrationMessage, setMigrationMessage] = useState('');
  const [sessionRefreshKey, setSessionRefreshKey] = useState(0);

  const [activeTab, setActiveTab] = useState<ActiveTab>('dialer');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [workspace, setWorkspace] = useState<WorkspaceConfig | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [carrierBalances, setCarrierBalances] = useState<CarrierBalanceSnapshot | null>(null);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invites, setInvites] = useState<StaffInvite[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [smsMessages, setSmsMessages] = useState<SmsMessage[]>([]);
  const [callLogs, setCallLogs] = useState<CallLog[]>([]);
  const [scripts, setScripts] = useState<VoiceScript[]>([]);
  const [clonedVoices, setClonedVoices] = useState<ClonedVoice[]>([]);
  const [ownedNumbers, setOwnedNumbers] = useState<OwnedPhoneNumber[]>([]);

  const [prefillCall, setPrefillCall] = useState({ phone: '', name: '' });
  const [prefillSms, setPrefillSms] = useState({ phone: '', name: '' });
  const [seedingSamples, setSeedingSamples] = useState(false);
  const [switchingTelephony, setSwitchingTelephony] = useState(false);
  const [settingUpTelnyx, setSettingUpTelnyx] = useState(false);

  const [incomingCall, setIncomingCall] = useState<IncomingCallEvent | null>(null);
  const [incomingError, setIncomingError] = useState('');
  const [answeringIncoming, setAnsweringIncoming] = useState(false);
  const [lastCallStatus, setLastCallStatus] = useState<(CallStatusEvent & { seq: number }) | null>(null);
  const [acceptedIncomingCall, setAcceptedIncomingCall] = useState<{
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phone: string;
    name: string;
    startedAt: number;
    seq: number;
  } | null>(null);

  const processedWebhookIds = useRef<Set<string>>(new Set());
  const contactsRef = useRef<Contact[]>([]);
  const workspaceRef = useRef<WorkspaceConfig | null>(null);
  const ownedNumbersRef = useRef<OwnedPhoneNumber[]>([]);
  const incomingCallRef = useRef<IncomingCallEvent | null>(null);
  const inboundRingStopRef = useRef<(() => void) | null>(null);
  const inboundRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncedInitialTelephonyRef = useRef(false);

  const clearInboundRetry = useCallback(() => {
    if (inboundRetryTimerRef.current) {
      clearTimeout(inboundRetryTimerRef.current);
      inboundRetryTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    contactsRef.current = contacts;
  }, [contacts]);

  useEffect(() => {
    workspaceRef.current = workspace;
  }, [workspace]);

  useEffect(() => {
    ownedNumbersRef.current = ownedNumbers;
  }, [ownedNumbers]);

  useEffect(() => {
    incomingCallRef.current = incomingCall;
    if (!incomingCall) {
      clearInboundRetry();
    }
  }, [incomingCall, clearInboundRetry]);

  const stopInboundRing = useCallback(() => {
    if (inboundRingStopRef.current) {
      inboundRingStopRef.current();
      inboundRingStopRef.current = null;
    }
  }, []);

  useEffect(() => {
    const handleUnlock = () => unlockAudio();
    window.addEventListener('pointerdown', handleUnlock, { once: true });
    window.addEventListener('keydown', handleUnlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', handleUnlock);
      window.removeEventListener('keydown', handleUnlock);
      stopInboundRing();
      clearInboundRetry();
    };
  }, [stopInboundRing, clearInboundRetry]);

  const isOwner = useMemo(() => {
    return Boolean(
      currentMember?.role === 'owner' ||
        currentMember?.role === 'admin' ||
        (workspace?.ownerId && user?.uid && workspace.ownerId === user.uid),
    );
  }, [currentMember, workspace, user]);

  const getToken = useCallback(async () => {
    return getSupabaseAccessToken();
  }, []);

  useEffect(() => {
    if (!supabase) {
      setUser(null);
      setAuthReady(true);
      return;
    }

    let mounted = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      setUser(mapSupabaseSessionUser(data.session));
      setAuthReady(true);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      setUser(mapSupabaseSessionUser(session));
      setAuthReady(true);
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (!user) {
      setAccessState('denied');
      setActiveWorkspaceId('');
      setCurrentMember(null);
      setWorkspace(null);
      setMembers([]);
      setInvites([]);
      setContacts([]);
      setSmsMessages([]);
      setCallLogs([]);
      setScripts([]);
      setClonedVoices([]);
      setOwnedNumbers([]);
      setCarrierBalances(null);
      syncedInitialTelephonyRef.current = false;
      return;
    }

    let cancelled = false;

    const bootstrapAccess = async () => {
      setAccessState('checking');
      setOnboardingError('');
      try {
        const token = await getToken();
        const resp = await fetch('/api/auth/session', {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await readJsonResponse<{
          error?: string;
          needsMigrations?: boolean;
          needsOnboarding?: boolean;
          migrations?: { missingItems?: string[]; message?: string };
          membership?: {
            id?: string;
            user_id?: string;
            workspace_id?: string;
            role?: WorkspaceMember['role'];
            active?: boolean;
            status?: string;
            display_name?: string;
            email?: string;
          } | null;
          workspace?: {
            id?: string;
            name?: string;
            owner_id?: string;
            owner_name?: string;
            approved?: boolean;
            approval_status?: 'pending' | 'approved' | 'suspended';
            phone_number?: string;
            telephony_provider?: WorkspaceConfig['telephonyProvider'];
            voice_provider?: WorkspaceConfig['voiceProvider'];
            voice_id?: string;
            voice_name?: string;
            voice_style_prompt?: string;
            voice_transcript?: string;
            base_voice_name?: BaseVoiceName;
            active_voice_doc_id?: string | null;
            monthly_budget_cents?: number;
            balance_cents?: number;
          } | null;
        }>(resp);

        if (cancelled) return;

        if (resp.status === 503 && data.needsMigrations) {
          setMigrationMissing(data.migrations?.missingItems || []);
          setMigrationMessage(
            data.error ||
              data.migrations?.message ||
              'Supabase migrations have not been applied yet.',
          );
          setAccessState('migrations_needed');
          return;
        }

        if (!resp.ok) {
          setOnboardingError(data.error || 'Could not verify workspace session.');
          setAccessState('denied');
          return;
        }

        if (data.needsOnboarding || !data.membership?.workspace_id) {
          const firstName = user.displayName.split(' ')[0] || 'My';
          setOnboardingWorkspaceName((prev) => prev || `${firstName} Workspace`);
          setAccessState('onboarding');
          return;
        }

        const isActive =
          data.membership.active !== false &&
          data.membership.status !== 'suspended' &&
          data.membership.status !== 'revoked';
        if (!isActive) {
          setAccessState('denied');
          return;
        }

        const wsId = data.membership.workspace_id;
        setCurrentMember({
          id: data.membership.id || user.uid,
          uid: data.membership.user_id || user.uid,
          workspaceId: wsId,
          email: data.membership.email || user.email,
          displayName: data.membership.display_name || user.displayName,
          role: data.membership.role || 'owner',
          active: true,
        });
        setActiveWorkspaceId(wsId);

        if (data.workspace) {
          setWorkspace({
            id: data.workspace.id || wsId,
            name: data.workspace.name || 'Workspace',
            ownerId: data.workspace.owner_id || user.uid,
            ownerName: data.workspace.owner_name || user.displayName,
            approved: Boolean(data.workspace.approved),
            approvalStatus:
              data.workspace.approval_status ||
              (data.workspace.approved ? 'approved' : 'pending'),
            phoneNumber: data.workspace.phone_number || '',
            telephonyProvider: data.workspace.telephony_provider || 'signalwire',
            voiceProvider: data.workspace.voice_provider || 'self-hosted',
            voiceId: data.workspace.voice_id || '',
            voiceName: data.workspace.voice_name || 'My Voice',
            voiceStylePrompt:
              data.workspace.voice_style_prompt || 'Warm, grounded, conversational tone',
            voiceTranscript: data.workspace.voice_transcript || '',
            baseVoiceName: data.workspace.base_voice_name || 'Charon',
            activeVoiceDocId: data.workspace.active_voice_doc_id || undefined,
            monthlyBudgetCents: data.workspace.monthly_budget_cents ?? 5000,
            balanceCents: data.workspace.balance_cents ?? 0,
          });
        }

        setAccessState('granted');
      } catch (err) {
        console.error('Access check error:', err);
        if (!cancelled) {
          setOnboardingError(err instanceof Error ? err.message : 'Access check failed.');
          setAccessState('denied');
        }
      }
    };

    void bootstrapAccess();
    return () => {
      cancelled = true;
    };
  }, [authReady, user, getToken, sessionRefreshKey]);

  const fetchWorkspaceData = useCallback(async () => {
    if (!user || !activeWorkspaceId) return;
    try {
      const token = await getToken();
      const resp = await fetch('/api/workspace/data', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) return;
      const data = await readJsonResponse<{
        workspace?: WorkspaceConfig;
        currentMember?: WorkspaceMember;
        members?: WorkspaceMember[];
        contacts?: Contact[];
        scripts?: VoiceScript[];
        clonedVoices?: ClonedVoice[];
        ownedNumbers?: OwnedPhoneNumber[];
        smsMessages?: SmsMessage[];
        callLogs?: CallLog[];
        invites?: StaffInvite[];
      }>(resp);

      if (data.workspace) setWorkspace(data.workspace);
      if (data.currentMember) setCurrentMember(data.currentMember);
      if (data.members) setMembers(data.members);
      if (data.contacts) setContacts(data.contacts);
      if (data.scripts) setScripts(data.scripts);
      if (data.clonedVoices) setClonedVoices(data.clonedVoices);
      if (data.ownedNumbers) setOwnedNumbers(data.ownedNumbers);
      if (data.smsMessages) setSmsMessages(data.smsMessages);
      if (data.callLogs) setCallLogs(data.callLogs);
      if (data.invites) setInvites(data.invites);
    } catch {
      // Ignore transient fetch failure
    }
  }, [user, activeWorkspaceId, getToken]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted' || !activeWorkspaceId) return;

    let cancelled = false;
    const loadStatus = async () => {
      try {
        const token = await getToken();
        const [statusResp, balanceResp] = await Promise.all([
          fetch('/api/config/status', {
            headers: { Authorization: `Bearer ${token}` },
          }),
          fetch('/api/billing/balance', {
            headers: { Authorization: `Bearer ${token}` },
          }),
        ]);
        if (statusResp.ok && !cancelled) {
          setProviderStatus(await readJsonResponse<ProviderStatus>(statusResp));
        }
        if (balanceResp.ok && !cancelled) {
          setCarrierBalances(await readJsonResponse<CarrierBalanceSnapshot>(balanceResp));
        }
      } catch {
        // Ignore transient status fetch failure
      }
    };
    void loadStatus();
    void fetchWorkspaceData();

    if (!supabase) {
      return () => {
        cancelled = true;
      };
    }

    const triggerRefresh = () => {
      if (!cancelled) {
        void fetchWorkspaceData();
      }
    };

    const channel = supabase
      .channel(`ws_${activeWorkspaceId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'workspaces', filter: `id=eq.${activeWorkspaceId}` },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'workspace_members',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'contacts',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'voice_scripts',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'cloned_voices',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'phone_numbers',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'sms_messages',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'call_logs',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'staff_invites',
          filter: `workspace_id=eq.${activeWorkspaceId}`,
        },
        triggerRefresh,
      )
      .subscribe();

    return () => {
      cancelled = true;
      void supabase?.removeChannel(channel);
    };
  }, [authReady, user, accessState, activeWorkspaceId, getToken, fetchWorkspaceData]);

  useEffect(() => {
    if (
      syncedInitialTelephonyRef.current ||
      !authReady ||
      !user ||
      accessState !== 'granted' ||
      !workspace ||
      !providerStatus
    ) {
      return;
    }
    syncedInitialTelephonyRef.current = true;
    const saved = workspace.telephonyProvider;
    const savedConfigured =
      (saved === 'twilio' && Boolean(providerStatus.twilioConfigured)) ||
      (saved === 'telnyx' && Boolean(providerStatus.telnyxConfigured)) ||
      (saved === 'signalwire' && Boolean(providerStatus.signalwireConfigured));
    if (savedConfigured && providerStatus.selectedTelephonyProvider !== saved) {
      void (async () => {
        try {
          const token = await getToken();
          const resp = await fetch('/api/config/telephony-provider', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ provider: saved }),
          });
          if (resp.ok) {
            setProviderStatus(await readJsonResponse<ProviderStatus>(resp));
          }
        } catch {
          // ignore transient initial carrier sync error
        }
      })();
    }
  }, [authReady, user, accessState, workspace, providerStatus]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted' || !activeWorkspaceId) return;
    const controller = new AbortController();
    const handledIncomingIds = new Set<string>();

    const matchesWorkspaceLine = (toPhone?: string, provider?: string): boolean => {
      const wsDigits = new Set<string>();
      for (const n of ownedNumbersRef.current) {
        if (n.status === 'active') {
          const d = normalizePhoneDigits(n.phoneNumber);
          if (d) wsDigits.add(d);
        }
      }
      const primaryPhoneDigits = normalizePhoneDigits(workspaceRef.current?.phoneNumber);
      if (primaryPhoneDigits) wsDigits.add(primaryPhoneDigits);

      if (provider === 'local-preview') {
        if (!toPhone || toPhone === 'Workspace Line' || wsDigits.size === 0) return true;
        return wsDigits.has(normalizePhoneDigits(toPhone));
      }
      if (wsDigits.size > 0) {
        const toDigits = normalizePhoneDigits(toPhone);
        return Boolean(toDigits) && wsDigits.has(toDigits);
      }
      return true;
    };

    const triggerIncomingCallPopup = (payload: IncomingCallEvent) => {
      if (!payload.providerCallId) return;
      if (!matchesWorkspaceLine(payload.toPhone, payload.provider)) return;
      if (incomingCallRef.current?.providerCallId === payload.providerCallId) return;
      if (handledIncomingIds.has(payload.providerCallId)) return;
      handledIncomingIds.add(payload.providerCallId);

      const normalizedFrom = payload.fromPhone.replace(/\D/g, '');
      const matchedContact = contactsRef.current.find(
        (c) => c.phone.replace(/\D/g, '') === normalizedFrom,
      );
      stopInboundRing();
      setIncomingError('');
      inboundRingStopRef.current = startInboundRingtone();
      setIncomingCall({
        ...payload,
        contactName: matchedContact?.name || payload.contactName || '',
      });
    };

    const listenWebhooks = async () => {
      let backoffMs = 1500;
      while (!controller.signal.aborted) {
        try {
          const token = await getToken();
          const resp = await fetch('/api/webhooks/stream', {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!resp.ok || !resp.body) {
            throw new Error(`Stream status ${resp.status}`);
          }
          backoffMs = 1500;
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() || '';
            for (const frame of frames) {
              const eventLine = frame.split('\n').find((l) => l.startsWith('event: '));
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!eventLine || !dataLine) continue;
              const eventType = eventLine.slice(7).trim();

              if (eventType === 'incoming_call') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as IncomingCallEvent;
                  triggerIncomingCallPopup(payload);
                } catch {
                  // Ignore malformed incoming_call event
                }
                continue;
              }

              if (eventType === 'call_status') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as CallStatusEvent;
                  if (!payload.providerCallId) continue;
                  setLastCallStatus({ ...payload, seq: Date.now() });
                  if (
                    incomingCallRef.current &&
                    incomingCallRef.current.providerCallId === payload.providerCallId &&
                    (payload.status === 'active' || payload.status === 'completed' || payload.status === 'failed')
                  ) {
                    stopInboundRing();
                    if (payload.status !== 'active') {
                      playHangupTone();
                    }
                    setIncomingCall(null);
                  }
                } catch {
                  // Ignore malformed call_status event
                }
                continue;
              }

              if (eventType !== 'sms') continue;
              try {
                const payload = JSON.parse(dataLine.slice(6)) as {
                  id: string;
                  toPhone?: string;
                  provider?: string;
                };
                if (!matchesWorkspaceLine(payload.toPhone, payload.provider)) continue;
                if (!payload.id || processedWebhookIds.current.has(payload.id)) continue;
                processedWebhookIds.current.add(payload.id);
                // Server already persisted inbound SMS to Postgres; refresh workspace inbox.
                void fetchWorkspaceData();
              } catch {
                // Ignore malformed SSE event
              }
            }
          }
        } catch {
          // Stream aborted or disconnected; retry below if still mounted
        }
        if (controller.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(8000, backoffMs + 1500);
      }
    };

    const pollPendingIncoming = async () => {
      try {
        const token = await getToken();
        const resp = await fetch('/api/calls/inbound/pending', {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!resp.ok) return;
        const data = await readJsonResponse<{ pending?: IncomingCallEvent[] }>(resp);
        const list = (data.pending || []).filter((item) =>
          matchesWorkspaceLine(item.toPhone, item.provider),
        );
        if (list.length > 0 && !incomingCallRef.current) {
          triggerIncomingCallPopup(list[0]);
        }
      } catch {
        // Ignore transient poll error
      }
    };

    void listenWebhooks();
    void pollPendingIncoming();
    const pendingInterval = setInterval(() => {
      void pollPendingIncoming();
    }, 2500);

    return () => {
      controller.abort();
      clearInterval(pendingInterval);
    };
  }, [authReady, user, accessState, activeWorkspaceId, stopInboundRing, fetchWorkspaceData]);

  const handleSignIn = async () => {
    setAuthError('');
    setAuthNotice('');
    setSigningIn(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthNotice('');
    if (!authEmail.trim() || !authPassword) {
      setAuthError('Please enter your email and password.');
      return;
    }
    if (authPassword.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }
    setSigningIn(true);
    try {
      if (authMode === 'signin') {
        await signInWithEmail(authEmail, authPassword);
      } else {
        const res = await signUpWithEmail(authEmail, authPassword, authName);
        if (res.needsEmailConfirmation) {
          setAuthNotice('Account created! Check your email inbox to confirm your address, then sign in.');
          setAuthMode('signin');
        }
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    stopInboundRing();
    await signOutSupabase();
  };

  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    setOnboardingError('');
    setSubmittingOnboarding(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/auth/create-workspace', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: onboardingWorkspaceName.trim() }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not create workspace.');
      }
      setSessionRefreshKey((k) => k + 1);
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : 'Could not create workspace.');
    } finally {
      setSubmittingOnboarding(false);
    }
  };

  const handleAcceptInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setOnboardingError('');
    if (!onboardingInviteToken.trim()) {
      setOnboardingError('Please enter your invite token.');
      return;
    }
    setSubmittingOnboarding(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/auth/accept-invite', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ token: onboardingInviteToken.trim() }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not accept invite.');
      }
      setSessionRefreshKey((k) => k + 1);
    } catch (err) {
      setOnboardingError(err instanceof Error ? err.message : 'Could not accept invite.');
    } finally {
      setSubmittingOnboarding(false);
    }
  };

  const attemptAnswerIncoming = async (targetCall: IncomingCallEvent, retryAttempt = 0) => {
    if (!user || !activeWorkspaceId || incomingCallRef.current?.providerCallId !== targetCall.providerCallId) return;
    if (retryAttempt === 0) {
      unlockAudio();
      stopInboundRing();
      clearInboundRetry();
      setIncomingError('');
      setAnsweringIncoming(true);
    }
    try {
      const token = await getToken();
      const resp = await fetch(`/api/calls/inbound/${encodeURIComponent(targetCall.providerCallId)}/answer`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (incomingCallRef.current?.providerCallId !== targetCall.providerCallId) return;
      if (!resp.ok) {
        const errData = await readJsonResponse<{ error?: string }>(resp).catch(
          () => ({}) as { error?: string },
        );
        if (resp.status === 409) {
          setIncomingError(
            retryAttempt < 20
              ? 'Caller is on the server verification prompt — auto-connecting as soon as they press a key...'
              : errData.error ||
                  'Waiting for caller to press any key on the verification prompt. Click Answer once they press a key.',
          );
          if (retryAttempt < 20) {
            inboundRetryTimerRef.current = setTimeout(() => {
              void attemptAnswerIncoming(targetCall, retryAttempt + 1);
            }, 2000);
            return;
          }
          setAnsweringIncoming(false);
          return;
        }
        clearInboundRetry();
        setAnsweringIncoming(false);
        playHangupTone();
        setIncomingCall(null);
        setIncomingError('');
        return;
      }

      const answerData = await readJsonResponse<{ logId?: string }>(resp).catch(
        () => ({}) as { logId?: string },
      );
      clearInboundRetry();
      const logId = answerData.logId || crypto.randomUUID();
      const mode = targetCall.provider === 'local-preview' ? 'local-preview' : 'pstn';
      void fetchWorkspaceData();

      setAcceptedIncomingCall({
        logId,
        providerCallId: targetCall.providerCallId,
        mode,
        phone: targetCall.fromPhone,
        name: targetCall.contactName || '',
        startedAt: Date.now(),
        seq: Date.now(),
      });
      setIncomingCall(null);
      setIncomingError('');
      setAnsweringIncoming(false);
      setActiveTab('dialer');
    } catch {
      clearInboundRetry();
      setAnsweringIncoming(false);
    }
  };

  const handleAnswerIncoming = async () => {
    if (!incomingCall) return;
    await attemptAnswerIncoming(incomingCall, 0);
  };

  const handleDeclineIncoming = async () => {
    if (!incomingCall) return;
    const callToDecline = incomingCall;
    clearInboundRetry();
    setAnsweringIncoming(false);
    stopInboundRing();
    playHangupTone();
    setIncomingCall(null);
    setIncomingError('');
    try {
      const token = await getToken();
      await fetch(`/api/calls/inbound/${encodeURIComponent(callToDecline.providerCallId)}/decline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Ignore decline cleanup error
    }
  };

  const handleTestIncomingRing = async () => {
    unlockAudio();
    const token = await getToken();
    const sampleContact = contacts[0];
    await fetch('/api/calls/test-inbound', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        fromPhone: sampleContact?.phone || '+15552104821',
        toPhone: workspace?.phoneNumber || providerStatus?.fromNumber || 'Workspace Line',
      }),
    });
  };

  const handleSelectTelephonyProvider = useCallback(
    async (nextProvider: 'telnyx' | 'twilio' | 'signalwire') => {
      if (!user || !activeWorkspaceId) return;
      setSwitchingTelephony(true);
      try {
        const token = await getToken();
        const resp = await fetch('/api/config/telephony-provider', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ provider: nextProvider }),
        });
        if (resp.ok) {
          setProviderStatus(await readJsonResponse<ProviderStatus>(resp));
        }
        if (isOwner) {
          await fetch('/api/workspace/settings', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ telephonyProvider: nextProvider }),
          }).catch(() => {});
          await fetchWorkspaceData();
        }
      } finally {
        setSwitchingTelephony(false);
      }
    },
    [user, activeWorkspaceId, isOwner, getToken, fetchWorkspaceData],
  );

  const handleAutoSetupTelnyx = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
    connectionId?: string;
    numberLinked?: boolean;
  }> => {
    if (!user || !activeWorkspaceId) return { ok: false, error: 'Sign in first.' };
    setSettingUpTelnyx(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/telnyx/auto-setup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<
        ProviderStatus & { ok?: boolean; error?: string; connectionId?: string; numberLinked?: boolean }
      >(resp);
      if (!resp.ok) {
        return { ok: false, error: data.error || 'Could not configure Call Server 1 voice app.' };
      }
      setProviderStatus(data);
      if (isOwner) {
        await fetch('/api/workspace/settings', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ telephonyProvider: 'telnyx' }),
        }).catch(() => {});
        await fetchWorkspaceData();
      }
      return {
        ok: true,
        connectionId: data.connectionId,
        numberLinked: data.numberLinked,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Call Server 1 auto-setup failed.',
      };
    } finally {
      setSettingUpTelnyx(false);
    }
  }, [user, activeWorkspaceId, isOwner, getToken, fetchWorkspaceData]);

  const handleAttachTelnyxOutboundProfile = useCallback(
    async (
      profileId?: string,
    ): Promise<{ ok: boolean; error?: string; outboundProfileId?: string }> => {
      if (!user) return { ok: false, error: 'Sign in first.' };
      setSettingUpTelnyx(true);
      try {
        const token = await getToken();
        const resp = await fetch('/api/config/telnyx/outbound-profile', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ profileId: (profileId || '').trim() || undefined }),
        });
        const data = await readJsonResponse<
          ProviderStatus & { ok?: boolean; error?: string; outboundProfileId?: string }
        >(resp);
        if (!resp.ok) {
          return { ok: false, error: data.error || 'Could not attach Outbound Voice Profile.' };
        }
        setProviderStatus(data);
        return { ok: true, outboundProfileId: data.outboundProfileId };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to attach Outbound Voice Profile.',
        };
      } finally {
        setSettingUpTelnyx(false);
      }
    },
    [user, getToken],
  );

  const handleVerifySignalWire = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/signalwire/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'Call Server 3 verification failed.' };
      }
      return { ok: true, message: data.message || 'Call Server 3 credentials verified.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to verify Call Server 3 credentials.',
      };
    }
  }, [user, getToken]);

  const handleVerifyRvc = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/rvc/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'RVC WebSocket check failed.' };
      }
      return { ok: true, message: data.message || 'RVC WebSocket connected.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to test RVC WebSocket.',
      };
    }
  }, [user, getToken]);

  const handleVerifyDeepgram = useCallback(async (): Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }> => {
    if (!user) return { ok: false, error: 'Sign in first.' };
    try {
      const token = await getToken();
      const resp = await fetch('/api/config/deepgram/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await readJsonResponse<{ ok?: boolean; message?: string; error?: string }>(resp);
      if (!resp.ok || !data.ok) {
        return { ok: false, error: data.error || 'Deepgram check failed.' };
      }
      return { ok: true, message: data.message || 'Deepgram Nova-3 streaming STT ready.' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to verify Deepgram.',
      };
    }
  }, [user, getToken]);

  const handleSelectClonedVoice = useCallback(
    async (voice: ClonedVoice) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(voice.id)}/select`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not select voice.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleDeleteClonedVoice = useCallback(
    async (voiceDocId: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(voiceDocId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not delete voice.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleSelectActiveNumber = useCallback(
    async (phoneNumber: string, provider?: SelectableTelephonyCarrier) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch('/api/numbers/select', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ phoneNumber, provider }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not select active number.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const handleReleaseNumber = useCallback(
    async (numberId: string, _phoneNumber: string) => {
      if (!activeWorkspaceId) return;
      const token = await getToken();
      const resp = await fetch(`/api/numbers/${encodeURIComponent(numberId)}/release`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not release number.');
      }
      await fetchWorkspaceData();
    },
    [activeWorkspaceId, getToken, fetchWorkspaceData],
  );

  const refreshCarrierBalances = useCallback(async (): Promise<CarrierBalanceSnapshot | null> => {
    if (!user) return null;
    try {
      const token = await getToken();
      const resp = await fetch('/api/billing/balance', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) return null;
      const snap = await readJsonResponse<CarrierBalanceSnapshot>(resp);
      setCarrierBalances(snap);
      return snap;
    } catch {
      return null;
    }
  }, [user, getToken]);

  const handleLoadSamples = async () => {
    if (!user || !activeWorkspaceId) return;
    setSeedingSamples(true);
    try {
      const token = await getToken();
      await fetch('/api/workspace/seed-samples', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await fetchWorkspaceData();
    } finally {
      setSeedingSamples(false);
    }
  };

  if (!authReady || (user && accessState === 'checking')) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-sm text-slate-600">Loading workspace...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="space-y-2">
            <span className="text-lg font-bold tracking-tight text-slate-900">Kall</span>
            <h1 className="text-2xl font-semibold text-slate-900">
              Private Cloned-Voice Dialer &amp; Shared SMS Workspace
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Sign in to launch your own isolated workspace with verified voices, dedicated phone numbers, and live calling.
            </p>
          </div>

          {!isSupabaseConfigured && (
            <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
              Supabase login is waiting for configuration. Set{' '}
              <span className="font-mono">VITE_SUPABASE_URL</span> and{' '}
              <span className="font-mono">VITE_SUPABASE_ANON_KEY</span> in your environment.
            </p>
          )}

          {authNotice && (
            <p className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              {authNotice}
            </p>
          )}

          {authError && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">{authError}</p>
          )}

          <div className="flex border border-slate-200 rounded-lg p-1 bg-slate-50">
            <button
              type="button"
              onClick={() => {
                setAuthMode('signin');
                setAuthError('');
              }}
              className={`flex-1 h-8 text-xs font-semibold rounded-md transition-colors ${
                authMode === 'signin'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setAuthMode('signup');
                setAuthError('');
              }}
              className={`flex-1 h-8 text-xs font-semibold rounded-md transition-colors ${
                authMode === 'signup'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Create Account
            </button>
          </div>

          <form onSubmit={handleEmailAuth} className="space-y-3">
            {authMode === 'signup' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Full name</label>
                <input
                  type="text"
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                  placeholder="Alex Rivera"
                  autoComplete="name"
                  className="w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>
            )}
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Email</label>
              <input
                type="email"
                required
                value={authEmail}
                onChange={(e) => setAuthEmail(e.target.value)}
                placeholder="you@company.com"
                autoComplete="email"
                className="w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Password</label>
              <input
                type="password"
                required
                minLength={6}
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="At least 6 characters"
                autoComplete={authMode === 'signin' ? 'current-password' : 'new-password'}
                className="w-full h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
            </div>
            <button
              type="submit"
              disabled={signingIn || !isSupabaseConfigured}
              className="w-full h-10 px-4 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors"
            >
              {signingIn
                ? 'Please wait...'
                : authMode === 'signin'
                  ? 'Sign In with Email'
                  : 'Create Account'}
            </button>
          </form>

          <div className="relative flex items-center py-1">
            <div className="flex-grow border-t border-slate-200" />
            <span className="shrink mx-3 text-xs uppercase tracking-wide text-slate-400">or</span>
            <div className="flex-grow border-t border-slate-200" />
          </div>

          <button
            type="button"
            onClick={handleSignIn}
            disabled={signingIn || !isSupabaseConfigured}
            className="w-full h-10 px-4 text-sm font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-60 rounded-lg transition-colors"
          >
            Continue with Google
          </button>

          <p className="text-xs text-slate-500">
            Every account gets its own private database, switchable voice clones, and phone numbers.
          </p>
        </div>
      </div>
    );
  }

  if (accessState === 'migrations_needed') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8 space-y-5">
          <div className="space-y-1.5">
            <h1 className="text-xl font-semibold text-slate-900">Supabase Database Setup Required</h1>
            <p className="text-sm text-slate-600">
              Signed in as <span className="font-mono text-slate-900">{user.email}</span>. {migrationMessage}
            </p>
          </div>
          {migrationMissing.length > 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-700 space-y-1">
              <p className="font-semibold text-slate-900">Missing items:</p>
              <ul className="list-disc pl-4 space-y-0.5 font-mono">
                {migrationMissing.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSessionRefreshKey((k) => k + 1)}
              className="h-10 px-4 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg"
            >
              Re-check Database
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 px-4 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (accessState === 'onboarding') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <h1 className="text-xl font-semibold text-slate-900">Set Up Your Workspace</h1>
              <p className="text-sm text-slate-600">
                Signed in as <span className="font-mono text-slate-900">{user.email}</span>. Create a new workspace or accept a team invite.
              </p>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-9 px-3 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg shrink-0"
            >
              Sign Out
            </button>
          </div>

          {onboardingError && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
              {onboardingError}
            </p>
          )}

          <form onSubmit={handleCreateWorkspace} className="space-y-3 border-b border-slate-200 pb-5">
            <label className="block text-sm font-medium text-slate-800">
              Create a New Workspace
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={onboardingWorkspaceName}
                onChange={(e) => setOnboardingWorkspaceName(e.target.value)}
                placeholder="My Business Workspace"
                className="flex-1 h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
              <button
                type="submit"
                disabled={submittingOnboarding}
                className="h-10 px-4 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg whitespace-nowrap"
              >
                Create Workspace
              </button>
            </div>
          </form>

          <form onSubmit={handleAcceptInvite} className="space-y-3">
            <label className="block text-sm font-medium text-slate-800">
              Or Accept a Team Invite
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={onboardingInviteToken}
                onChange={(e) => setOnboardingInviteToken(e.target.value)}
                placeholder="Paste invite token"
                className="flex-1 h-10 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
              <button
                type="submit"
                disabled={submittingOnboarding}
                className="h-10 px-4 text-sm font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-60 rounded-lg whitespace-nowrap"
              >
                Accept Invite
              </button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  if (accessState === 'denied') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-5">
          <div className="space-y-1.5">
            <h1 className="text-xl font-semibold text-slate-900">Workspace Access Suspended</h1>
            <p className="text-sm text-slate-600">
              You are signed in as <span className="font-mono text-slate-900">{user.email}</span>, whose access is currently inactive in this workspace.
            </p>
            {onboardingError && (
              <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
                {onboardingError}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSessionRefreshKey((k) => k + 1)}
              className="h-10 px-4 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg"
            >
              Check Access Again
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 px-4 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof Phone }> = [
    { id: 'dialer', label: 'Dialer & Calls', icon: Phone },
    { id: 'sms', label: 'SMS Inbox', icon: MessageSquare },
    { id: 'voice', label: 'Voice Clone Studio', icon: Mic },
    { id: 'numbers', label: 'Numbers & Balance', icon: CreditCard },
    { id: 'contacts', label: 'Contacts', icon: Users },
    { id: 'staff', label: 'Staff & Access', icon: Shield },
    { id: 'stack', label: 'Stack & Cost Guide', icon: SlidersHorizontal },
  ];

  const activeLabel = navItems.find((n) => n.id === activeTab)?.label || 'Dialer & Calls';
  const activeLineDisplay = workspace?.phoneNumber || providerStatus?.fromNumber || 'No number yet';
  const preferredServer =
    providerStatus?.activeTelephonyProvider || providerStatus?.selectedTelephonyProvider;
  const preferredServerBal = preferredServer
    ? carrierBalances?.carriers?.[preferredServer]
    : undefined;
  const firstNumericBal = (['telnyx', 'twilio', 'signalwire'] as const)
    .map((k) => carrierBalances?.carriers?.[k])
    .find((entry) => entry?.balance !== undefined && Number.isFinite(Number(entry.balance)));
  const liveBalEntry =
    preferredServerBal?.balance !== undefined && Number.isFinite(Number(preferredServerBal.balance))
      ? preferredServerBal
      : firstNumericBal;
  const trackedSpendCents =
    callLogs.reduce((acc, c) => acc + (Number(c.estimatedCostCents) || 0), 0) +
    smsMessages.reduce((acc, m) => acc + (Number(m.costCents) || 0), 0);
  const balanceDisplay = liveBalEntry
    ? `${liveBalEntry.currency === 'USD' || !liveBalEntry.currency ? '$' : `${liveBalEntry.currency} `}${Number(liveBalEntry.balance).toFixed(2)}`
    : trackedSpendCents > 0
      ? `$${(trackedSpendCents / 100).toFixed(2)} spent`
      : 'Live Billing';

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <aside
        className={`fixed inset-y-0 left-0 z-30 w-64 bg-white border-r border-slate-200 flex flex-col transition-transform lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-5 border-b border-slate-200 flex items-center justify-between">
          <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap">
            RelayTone
          </span>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1.5 text-slate-500 hover:text-slate-900"
            aria-label="Close navigation"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full h-10 px-3 flex items-center gap-3 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-teal-50 text-teal-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-2 text-xs text-slate-500">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-slate-700 truncate">
              {workspace?.voiceName || 'My Voice'}
            </span>
            <button
              type="button"
              onClick={() => {
                setActiveTab('numbers');
                setMobileNavOpen(false);
              }}
              className="font-mono tabular-nums font-semibold text-teal-800 hover:underline shrink-0"
            >
              {balanceDisplay}
            </button>
          </div>
          <div className="truncate font-mono tabular-nums">
            {providerStatus?.activeTelephonyProvider
              ? `${formatCallServerLabel(providerStatus.activeTelephonyProvider)} · ${activeLineDisplay}`
              : providerStatus?.selectedTelephonyProvider
                ? `${formatCallServerLabel(providerStatus.selectedTelephonyProvider)} · ${activeLineDisplay}`
                : 'Audio Test mode'}
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-slate-500 truncate">
              <span>{workspace?.name || 'Workspace'}</span>
              <span className="mx-2 text-slate-300">/</span>
              <span className="font-semibold text-slate-900">{activeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {contacts.length === 0 && scripts.length === 0 && (
              <button
                type="button"
                onClick={handleLoadSamples}
                disabled={seedingSamples}
                className="hidden sm:inline-flex h-9 px-3 items-center gap-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {seedingSamples ? 'Loading...' : 'Load Sample Contacts & Scripts'}
              </button>
            )}

            <button
              type="button"
              onClick={() => setActiveTab('numbers')}
              className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="View balance and phone numbers"
            >
              <CreditCard className="w-3.5 h-3.5 text-teal-700" />
              <span className="font-mono tabular-nums font-semibold text-slate-900">{balanceDisplay}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('dialer')}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Phone className="w-3.5 h-3.5" />
              New Call
            </button>

            <div className="hidden md:flex items-center gap-2 text-xs text-slate-600 pl-2 border-l border-slate-200">
              <span className="max-w-[160px] truncate">{user.email}</span>
              <span className="text-slate-400">({isOwner ? 'Owner' : 'Staff'})</span>
            </div>

            <button
              type="button"
              onClick={handleSignOut}
              className="h-9 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto space-y-5">
          {workspace && (!workspace.approved || workspace.approvalStatus !== 'approved') && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-1 text-xs text-amber-950">
                  <p className="font-semibold text-sm">
                    Workspace Approval Required Before Live Calling, SMS, or Purchasing Numbers
                  </p>
                  <p>
                    Workspace ID: <span className="font-mono font-semibold">{activeWorkspaceId}</span> ·
                    You can upload and verify your voice right now. Approve this workspace in your Supabase SQL editor to unlock calling &amp; SMS:
                  </p>
                  <p className="font-mono bg-white/80 border border-amber-200 rounded px-2.5 py-1 text-[11px] break-all">
                    UPDATE public.workspaces SET approved = true, approval_status = &apos;approved&apos; WHERE id = &apos;{activeWorkspaceId}&apos;;
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void fetchWorkspaceData()}
                className="h-8 px-3 text-xs font-semibold text-amber-900 bg-white border border-amber-300 hover:bg-amber-100 rounded-lg shrink-0"
              >
                Re-check Approval
              </button>
            </div>
          )}

          {activeTab === 'dialer' && (
            <DialerPanel
              workspace={workspace}
              providerStatus={providerStatus}
              ownedNumbers={ownedNumbers}
              clonedVoices={clonedVoices}
              onSelectClonedVoice={handleSelectClonedVoice}
              contacts={contacts}
              callLogs={callLogs}
              scripts={scripts}
              prefillPhone={prefillCall.phone}
              prefillName={prefillCall.name}
              onClearPrefill={() => setPrefillCall({ phone: '', name: '' })}
              lastCallStatus={lastCallStatus}
              acceptedIncomingCall={acceptedIncomingCall}
              onClearAcceptedIncoming={() => setAcceptedIncomingCall(null)}
              onTestIncomingRing={handleTestIncomingRing}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              onAutoSetupTelnyx={handleAutoSetupTelnyx}
              onAttachTelnyxOutboundProfile={handleAttachTelnyxOutboundProfile}
              settingUpTelnyx={settingUpTelnyx}
              getToken={getToken}
              onCreateCallLog={async () => {
                await fetchWorkspaceData();
                return crypto.randomUUID();
              }}
              onUpdateCallLog={async (callId, patch) => {
                const token = await getToken();
                await fetch(`/api/calls/${encodeURIComponent(callId)}/telemetry`, {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(patch),
                }).catch(() => {});
                void fetchWorkspaceData();
              }}
            />
          )}

          {activeTab === 'sms' && (
            <SmsInboxPanel
              workspace={workspace}
              providerStatus={providerStatus}
              contacts={contacts}
              messages={smsMessages}
              prefillPhone={prefillSms.phone}
              prefillName={prefillSms.name}
              onClearPrefill={() => setPrefillSms({ phone: '', name: '' })}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              getToken={getToken}
              onRefreshWorkspace={fetchWorkspaceData}
              onJumpToCall={(phone, name) => {
                setPrefillCall({ phone, name });
                setActiveTab('dialer');
              }}
            />
          )}

          {activeTab === 'voice' && (
            <VoiceStudioPanel
              isOwner={isOwner}
              workspace={workspace}
              providerStatus={providerStatus}
              clonedVoices={clonedVoices}
              scripts={scripts}
              getToken={getToken}
              onSaveVoiceProfile={async (patch) => {
                const token = await getToken();
                const resp = await fetch('/api/workspace/settings', {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(patch),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not update settings.');
                await fetchWorkspaceData();
              }}
              onSelectClonedVoice={handleSelectClonedVoice}
              onDeleteClonedVoice={handleDeleteClonedVoice}
              onCreateScript={async (sc) => {
                const token = await getToken();
                const resp = await fetch('/api/scripts', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(sc),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not create script.');
                await fetchWorkspaceData();
              }}
              onDeleteScript={async (scriptId) => {
                const token = await getToken();
                const resp = await fetch(`/api/scripts/${encodeURIComponent(scriptId)}`, {
                  method: 'DELETE',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not delete script.');
                await fetchWorkspaceData();
              }}
              onRefreshWorkspace={fetchWorkspaceData}
            />
          )}

          {activeTab === 'numbers' && (
            <NumbersBalancePanel
              isOwner={isOwner}
              workspace={workspace}
              providerStatus={providerStatus}
              ownedNumbers={ownedNumbers}
              callLogs={callLogs}
              smsMessages={smsMessages}
              carrierBalances={carrierBalances}
              onRefreshBalances={refreshCarrierBalances}
              onRefreshWorkspace={fetchWorkspaceData}
              getToken={getToken}
              onSelectActiveNumber={handleSelectActiveNumber}
              onReleaseNumber={handleReleaseNumber}
            />
          )}

          {activeTab === 'contacts' && (
            <ContactsPanel
              contacts={contacts}
              onCreateContact={async (payload) => {
                const token = await getToken();
                const resp = await fetch('/api/contacts', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify(payload),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not save contact.');
                await fetchWorkspaceData();
              }}
              onDeleteContact={async (id) => {
                const token = await getToken();
                const resp = await fetch(`/api/contacts/${encodeURIComponent(id)}`, {
                  method: 'DELETE',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not delete contact.');
                await fetchWorkspaceData();
              }}
              onCallContact={(phone, name) => {
                setPrefillCall({ phone, name });
                setActiveTab('dialer');
              }}
              onSmsContact={(phone, name) => {
                setPrefillSms({ phone, name });
                setActiveTab('sms');
              }}
            />
          )}

          {activeTab === 'staff' && (
            <StaffPanel
              isOwner={isOwner}
              currentUid={user.uid}
              members={members}
              invites={invites}
              onInviteStaff={async (email, name) => {
                const token = await getToken();
                const resp = await fetch('/api/staff/invite', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ email, name }),
                });
                const data = await readJsonResponse<{ invite?: StaffInvite; error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not create invite.');
                await fetchWorkspaceData();
                return { token: data.invite?.token };
              }}
              onRevokeInvite={async (inviteId) => {
                const token = await getToken();
                const resp = await fetch(`/api/staff/invites/${encodeURIComponent(inviteId)}/revoke`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${token}` },
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not revoke invite.');
                await fetchWorkspaceData();
              }}
              onToggleMemberActive={async (memberId, active) => {
                const token = await getToken();
                const resp = await fetch(`/api/staff/members/${encodeURIComponent(memberId)}/active`, {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ active }),
                });
                const data = await readJsonResponse<{ error?: string }>(resp);
                if (!resp.ok) throw new Error(data.error || 'Could not update member.');
                await fetchWorkspaceData();
              }}
            />
          )}

          {activeTab === 'stack' && (
            <StackCostPanel
              providerStatus={providerStatus}
              callLogs={callLogs}
              smsMessages={smsMessages}
              onSelectTelephonyProvider={handleSelectTelephonyProvider}
              switchingTelephony={switchingTelephony}
              onAutoSetupTelnyx={handleAutoSetupTelnyx}
              onAttachTelnyxOutboundProfile={handleAttachTelnyxOutboundProfile}
              onVerifySignalWire={handleVerifySignalWire}
              onVerifyRvc={handleVerifyRvc}
              onVerifyDeepgram={handleVerifyDeepgram}
              settingUpTelnyx={settingUpTelnyx}
            />
          )}
        </main>
      </div>

      {incomingCall && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-2xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center animate-pulse shrink-0">
                  <PhoneIncoming className="w-6 h-6" />
                </div>
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                    Incoming Call · Ringing
                  </span>
                  <h3 className="text-lg font-bold text-slate-900 mt-0.5">
                    {incomingCall.contactName || incomingCall.fromPhone}
                  </h3>
                  <p className="text-sm font-mono tabular-nums text-slate-600">
                    {incomingCall.fromPhone}
                  </p>
                </div>
              </div>
              <span className="text-xs font-medium text-slate-500 bg-slate-100 px-2.5 py-1 rounded-md">
                {formatCallServerLabel(incomingCall.provider)}
              </span>
            </div>

            <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5">
              Calling line: <span className="font-mono text-slate-800">{incomingCall.toPhone || activeLineDisplay}</span> · Answer to talk in <strong>{workspace?.voiceName || 'My Voice'}</strong>.
            </div>

            {incomingError && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5 leading-relaxed">
                {incomingError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-xl transition-colors"
              >
                <PhoneOff className="w-4 h-4" />
                Decline
              </button>
              <button
                type="button"
                disabled={answeringIncoming}
                onClick={handleAnswerIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 rounded-xl transition-colors"
              >
                <Phone className="w-4 h-4" />
                {answeringIncoming ? 'Answering...' : 'Answer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
