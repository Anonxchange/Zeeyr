import { useEffect, useMemo, useState } from 'react';
import { MessageSquare, Send, Sparkles, Search, Phone, Plus, AlertCircle } from 'lucide-react';
import type { Contact, ProviderStatus, SmsMessage, WorkspaceConfig } from '../types';
import { readJsonResponse } from '../utils/http';
import { formatCallServerLabel } from '../utils/serverLabels';

interface SmsInboxPanelProps {
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  contacts: Contact[];
  messages: SmsMessage[];
  prefillPhone: string;
  prefillName: string;
  onClearPrefill: () => void;
  onSelectTelephonyProvider?: (provider: 'telnyx' | 'twilio' | 'signalwire') => Promise<void>;
  switchingTelephony?: boolean;
  getToken: () => Promise<string>;
  onRefreshWorkspace?: () => Promise<void>;
  onJumpToCall: (phone: string, name: string) => void;
}

export function SmsInboxPanel({
  workspace,
  providerStatus,
  contacts,
  messages,
  prefillPhone,
  prefillName,
  onClearPrefill,
  onSelectTelephonyProvider,
  switchingTelephony,
  getToken,
  onRefreshWorkspace,
  onJumpToCall,
}: SmsInboxPanelProps) {
  const [selectedPhone, setSelectedPhone] = useState<string>('');
  const [newThreadPhone, setNewThreadPhone] = useState('');
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (prefillPhone) {
      setSelectedPhone(prefillPhone);
      setNewThreadOpen(false);
      onClearPrefill();
    }
  }, [prefillPhone, onClearPrefill]);

  const threads = useMemo(() => {
    const map = new Map<
      string,
      {
        phone: string;
        name: string;
        lastMessage: SmsMessage;
        count: number;
      }
    >();
    for (const msg of messages) {
      const existing = map.get(msg.contactPhone);
      const contactMatch = contacts.find((c) => c.phone === msg.contactPhone);
      const displayName = msg.contactName || contactMatch?.name || msg.contactPhone;
      if (!existing) {
        map.set(msg.contactPhone, {
          phone: msg.contactPhone,
          name: displayName,
          lastMessage: msg,
          count: 1,
        });
      } else {
        existing.count += 1;
      }
    }
    const list = Array.from(map.values());
    const q = searchQuery.trim().toLowerCase();
    return q
      ? list.filter(
          (t) =>
            t.phone.toLowerCase().includes(q) ||
            t.name.toLowerCase().includes(q) ||
            t.lastMessage.body.toLowerCase().includes(q),
        )
      : list;
  }, [messages, contacts, searchQuery]);

  useEffect(() => {
    if (!selectedPhone && threads.length > 0 && !newThreadOpen) {
      setSelectedPhone(threads[0].phone);
    }
  }, [threads, selectedPhone, newThreadOpen]);

  const activeThreadMessages = useMemo(() => {
    if (!selectedPhone) return [];
    return messages
      .filter((m) => m.contactPhone === selectedPhone)
      .slice()
      .reverse();
  }, [messages, selectedPhone]);

  const activeContactName = useMemo(() => {
    const found = contacts.find((c) => c.phone === selectedPhone);
    if (found) return found.name;
    const fromMsg = activeThreadMessages.find((m) => m.contactName)?.contactName;
    return fromMsg || prefillName || selectedPhone;
  }, [contacts, selectedPhone, activeThreadMessages, prefillName]);

  const handleAiDraftReply = async () => {
    setErrorMsg('');
    setDrafting(true);
    try {
      const token = await getToken();
      const latestInbound = activeThreadMessages
        .slice()
        .reverse()
        .find((m) => m.direction === 'inbound');
      const context = latestInbound?.body || replyText || 'Follow up with customer about availability.';
      const resp = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          kind: 'sms-reply',
          context,
          ownerName: workspace?.ownerName || 'the business owner',
        }),
      });
      const data = await readJsonResponse<{ draft?: string; error?: string }>(resp);
      if (!resp.ok || !data.draft) throw new Error(data.error || 'Could not draft reply.');
      setReplyText(data.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'AI draft failed.');
    } finally {
      setDrafting(false);
    }
  };

  const handleSendSms = async () => {
    setErrorMsg('');
    const targetPhone = (newThreadOpen ? newThreadPhone : selectedPhone).trim();
    if (!targetPhone) {
      setErrorMsg('Select a conversation or enter a phone number.');
      return;
    }
    if (!replyText.trim()) {
      setErrorMsg('Enter an SMS message to send.');
      return;
    }
    setSending(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/sms/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: targetPhone,
          fromNumber: workspace?.phoneNumber || undefined,
          body: replyText.trim(),
          telephonyProvider:
            providerStatus?.selectedTelephonyProvider ||
            providerStatus?.activeTelephonyProvider ||
            (workspace?.telephonyProvider === 'twilio' || workspace?.telephonyProvider === 'signalwire'
              ? workspace.telephonyProvider
              : 'telnyx'),
        }),
      });
      const data = await readJsonResponse<{
        provider?: string;
        providerMessageId?: string;
        status?: SmsMessage['status'];
        costCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) throw new Error(data.error || 'Failed to send SMS.');

      await onRefreshWorkspace?.();
      setSelectedPhone(targetPhone);
      setNewThreadOpen(false);
      setNewThreadPhone('');
      setReplyText('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not send SMS.');
    } finally {
      setSending(false);
    }
  };

  const handleSimulateInbound = async () => {
    const targetPhone = (selectedPhone || newThreadPhone || '+15553910420').trim();
    setSimulating(true);
    setErrorMsg('');
    try {
      const token = await getToken();
      const contactMatch = contacts.find((c) => c.phone === targetPhone);
      const resp = await fetch('/api/sms/test-inbound', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          contactPhone: targetPhone,
          contactName: contactMatch?.name || 'Inbound Caller',
          messageBody: 'Hi! Saw I missed a call from your office—are you available around 2 PM today?',
          provider: providerStatus?.activeTelephonyProvider || 'webhook-test',
        }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) throw new Error(data.error || 'Failed to simulate inbound SMS.');
      await onRefreshWorkspace?.();
      setSelectedPhone(targetPhone);
      setNewThreadOpen(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to log inbound SMS.');
    } finally {
      setSimulating(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden grid grid-cols-1 lg:grid-cols-12 min-h-[600px]">
      <aside className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-slate-200 flex flex-col">
        <div className="p-4 border-b border-slate-200 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Shared SMS Inbox</h2>
              <p className="text-xs text-slate-500">
                {providerStatus?.activeTelephonyProvider
                  ? `Active: ${formatCallServerLabel(providerStatus.activeTelephonyProvider)} (${workspace?.phoneNumber || providerStatus.fromNumber})`
                  : providerStatus?.selectedTelephonyProvider
                    ? `${formatCallServerLabel(providerStatus.selectedTelephonyProvider)} selected (setup required)`
                    : 'Local log ready'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setNewThreadOpen(true);
                setSelectedPhone('');
              }}
              className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              New SMS
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-slate-500">Call server</span>
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
              {(['telnyx', 'twilio', 'signalwire'] as const).map((p) => {
                const fallbackCarrier =
                  workspace?.telephonyProvider === 'twilio' || workspace?.telephonyProvider === 'signalwire'
                    ? workspace.telephonyProvider
                    : 'telnyx';
                const active =
                  (providerStatus?.selectedTelephonyProvider ||
                    providerStatus?.activeTelephonyProvider ||
                    fallbackCarrier) === p;
                const ready =
                  p === 'telnyx'
                    ? Boolean(providerStatus?.telnyxSmsConfigured ?? providerStatus?.telnyxConfigured)
                    : p === 'signalwire'
                      ? Boolean(providerStatus?.signalwireConfigured)
                      : Boolean(providerStatus?.twilioConfigured);
                const label = formatCallServerLabel(p);
                return (
                  <button
                    key={p}
                    type="button"
                    disabled={Boolean(switchingTelephony)}
                    onClick={() => void onSelectTelephonyProvider?.(p)}
                    title={ready ? `${label} connected` : `${label} setup pending`}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-white text-slate-900 shadow-sm'
                        : ready
                          ? 'text-slate-700 hover:text-slate-900'
                          : 'text-slate-400 hover:text-slate-700'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search conversations..."
              className="w-full h-9 pl-8 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {threads.length === 0 ? (
            <div className="p-6 text-center space-y-3">
              <MessageSquare className="w-7 h-7 text-slate-300 mx-auto" />
              <p className="text-sm font-medium text-slate-700">No SMS threads yet</p>
              <p className="text-xs text-slate-500">
                Send a message or test an inbound customer SMS to see live shared inbox threading.
              </p>
              <button
                type="button"
                onClick={handleSimulateInbound}
                disabled={simulating}
                className="px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-lg transition-colors"
              >
                {simulating ? 'Receiving...' : 'Receive Sample Inbound SMS'}
              </button>
            </div>
          ) : (
            threads.map((t) => {
              const active = selectedPhone === t.phone && !newThreadOpen;
              return (
                <button
                  key={t.phone}
                  type="button"
                  onClick={() => {
                    setSelectedPhone(t.phone);
                    setNewThreadOpen(false);
                  }}
                  className={`w-full text-left p-3.5 transition-colors ${
                    active ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-slate-900 truncate">{t.name}</span>
                    <span className="text-xs font-mono tabular-nums text-slate-400 shrink-0">
                      {t.count}
                    </span>
                  </div>
                  <div className="text-xs font-mono tabular-nums text-slate-500 mt-0.5">{t.phone}</div>
                  <p className="text-xs text-slate-600 mt-1 line-clamp-1">
                    {t.lastMessage.direction === 'outbound' ? 'You: ' : ''}
                    {t.lastMessage.body}
                  </p>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <div className="lg:col-span-8 flex flex-col">
        <div className="p-4 sm:px-6 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          {newThreadOpen ? (
            <div className="flex items-center gap-2 flex-1 max-w-sm">
              <span className="text-xs font-medium text-slate-500 shrink-0">To:</span>
              <input
                type="tel"
                value={newThreadPhone}
                onChange={(e) => setNewThreadPhone(e.target.value)}
                placeholder="+15552345678"
                className="flex-1 h-9 px-3 text-sm font-mono tabular-nums bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
            </div>
          ) : (
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                {selectedPhone ? activeContactName : 'Select a conversation'}
              </h3>
              {selectedPhone && (
                <p className="text-xs font-mono tabular-nums text-slate-500">{selectedPhone}</p>
              )}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSimulateInbound}
              disabled={simulating}
              className="h-8 px-3 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {simulating ? 'Receiving...' : 'Test Inbound SMS'}
            </button>
            {selectedPhone && (
              <button
                type="button"
                onClick={() => onJumpToCall(selectedPhone, activeContactName)}
                className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Phone className="w-3.5 h-3.5" />
                Call in Cloned Voice
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 p-4 sm:p-6 space-y-3 overflow-y-auto bg-slate-50/50 max-h-[420px]">
          {activeThreadMessages.length === 0 ? (
            <div className="h-full flex items-center justify-center text-sm text-slate-500">
              {newThreadOpen
                ? 'Compose your first message below.'
                : 'Select a thread or start a new SMS conversation.'}
            </div>
          ) : (
            activeThreadMessages.map((msg) => {
              const outbound = msg.direction === 'outbound';
              return (
                <div key={msg.id} className={`flex flex-col ${outbound ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-md px-3.5 py-2.5 rounded-xl text-sm ${
                      outbound
                        ? 'bg-teal-700 text-white'
                        : 'bg-white border border-slate-200 text-slate-900'
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words">{msg.body}</p>
                  </div>
                  <div className="flex items-center gap-2 mt-1 text-xs text-slate-400">
                    <span>{outbound ? msg.handledByName : 'Customer'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{msg.status}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">${(msg.costCents / 100).toFixed(4)}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="p-4 border-t border-slate-200 bg-white space-y-2.5">
          {errorMsg && (
            <div className="flex items-center gap-2 text-xs text-red-700">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1.5">
              <textarea
                rows={2}
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendSms();
                  }
                }}
                placeholder="Type an SMS reply (staff attribution is logged automatically)..."
                className="w-full p-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
              />
              <div className="flex items-center justify-between text-xs text-slate-500">
                <button
                  type="button"
                  onClick={handleAiDraftReply}
                  disabled={drafting}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 hover:text-teal-800 disabled:opacity-50"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {drafting ? 'Drafting...' : 'AI Draft Reply'}
                </button>
                <span className="font-mono tabular-nums">{replyText.length} / 1600 chars</span>
              </div>
            </div>
            <button
              type="button"
              onClick={handleSendSms}
              disabled={sending || !replyText.trim()}
              className="h-10 px-4 inline-flex items-center gap-2 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 mb-6"
            >
              <Send className="w-3.5 h-3.5" />
              {sending ? 'Sending...' : 'Send SMS'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
