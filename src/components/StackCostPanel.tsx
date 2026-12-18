import { useMemo, useState } from 'react';
import { DollarSign } from 'lucide-react';
import type { CallLog, ProviderStatus, SmsMessage } from '../types';
import { formatCallServerLabel, formatVoiceEngineLabel } from '../utils/serverLabels';

interface StackCostPanelProps {
  providerStatus: ProviderStatus | null;
  callLogs: CallLog[];
  smsMessages: SmsMessage[];
  onSelectTelephonyProvider?: (provider: 'telnyx' | 'twilio' | 'signalwire') => Promise<void>;
  switchingTelephony?: boolean;
  onAutoSetupTelnyx?: () => Promise<{
    ok: boolean;
    error?: string;
    connectionId?: string;
    numberLinked?: boolean;
  }>;
  onAttachTelnyxOutboundProfile?: (profileId?: string) => Promise<{
    ok: boolean;
    error?: string;
    outboundProfileId?: string;
  }>;
  onVerifySignalWire?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  onVerifyRvc?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  onVerifyDeepgram?: () => Promise<{
    ok: boolean;
    message?: string;
    error?: string;
  }>;
  settingUpTelnyx?: boolean;
}

export function StackCostPanel({
  providerStatus,
  callLogs,
  smsMessages,
  onSelectTelephonyProvider,
  switchingTelephony,
  onAutoSetupTelnyx,
  onAttachTelnyxOutboundProfile,
  onVerifySignalWire,
  onVerifyRvc,
  onVerifyDeepgram,
  settingUpTelnyx,
}: StackCostPanelProps) {
  const [monthlyMinutes, setMonthlyMinutes] = useState(1500);
  const [monthlySms, setMonthlySms] = useState(2000);
  const [telnyxSetupMsg, setTelnyxSetupMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [signalwireVerifyMsg, setSignalwireVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingSignalwire, setVerifyingSignalwire] = useState(false);
  const [rvcVerifyMsg, setRvcVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingRvc, setVerifyingRvc] = useState(false);
  const [deepgramVerifyMsg, setDeepgramVerifyMsg] = useState<{
    tone: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [verifyingDeepgram, setVerifyingDeepgram] = useState(false);
  const [telnyxProfileIdInput, setTelnyxProfileIdInput] = useState('');

  const actualSpendDollars = useMemo(() => {
    const callCents = callLogs.reduce((acc, c) => acc + (c.estimatedCostCents || 0), 0);
    const smsCents = smsMessages.reduce((acc, m) => acc + (m.costCents || 0), 0);
    return (callCents + smsCents) / 100;
  }, [callLogs, smsMessages]);

  const stackComparisons = useMemo(() => {
    // Average ~750 chars spoken per minute of cloned voice call
    const charsPerMin = 750;
    const totalCharsK = (monthlyMinutes * charsPerMin) / 1000;

    return [
      {
        name: 'Call Server 1 + Voice Engine Dedicated',
        fit: 'Lowest cost at >2,000 mins/mo',
        callRate: '$0.004 / min',
        voiceRate: '$0 / char (fixed $12 VPS)',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + 12 + monthlyMinutes * 0.004 + monthlySms * 0.004,
      },
      {
        name: 'Call Server 1 + Voice Engine HD (Recommended)',
        fit: 'Cheapest zero-ops cloud stack',
        callRate: '$0.004 / min',
        voiceRate: '$0.015 / 1K chars',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + monthlyMinutes * 0.004 + totalCharsK * 0.015 + monthlySms * 0.004,
      },
      {
        name: 'Call Server 3 + Voice Engine HD',
        fit: 'Low-cost LaML + two-way Media Streams',
        callRate: '$0.0045 / min',
        voiceRate: '$0.015 / 1K chars',
        smsRate: '$0.0045 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + monthlyMinutes * 0.0045 + totalCharsK * 0.015 + monthlySms * 0.0045,
      },
      {
        name: 'Call Server 1 + Voice Engine Ultra',
        fit: 'Lowest live call latency (~90ms)',
        callRate: '$0.004 / min',
        voiceRate: '$0.040 / 1K chars',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + monthlyMinutes * 0.004 + totalCharsK * 0.04 + monthlySms * 0.004,
      },
      {
        name: 'Call Server 2 + Voice Engine Studio (Baseline)',
        fit: 'Standard high-throughput routing',
        callRate: '$0.013 / min',
        voiceRate: '$0.150 / 1K chars',
        smsRate: '$0.0079 / SMS',
        didCost: '$1.15 / mo',
        monthlyTotal: 1.15 + monthlyMinutes * 0.013 + totalCharsK * 0.15 + monthlySms * 0.0079,
      },
    ];
  }, [monthlyMinutes, monthlySms]);

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Tracked Workspace Spend</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            ${actualSpendDollars.toFixed(4)}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {callLogs.length} calls · {smsMessages.length} SMS logged
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-slate-500">Routing Server</p>
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
              {(['telnyx', 'twilio', 'signalwire'] as const).map((p) => {
                const selected =
                  (providerStatus?.selectedTelephonyProvider ||
                    providerStatus?.activeTelephonyProvider ||
                    'telnyx') === p;
                const ready =
                  p === 'telnyx'
                    ? Boolean(providerStatus?.telnyxConfigured)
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
                      selected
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
          <p className="text-lg font-semibold text-slate-900">
            {providerStatus?.activeTelephonyProvider
              ? `${formatCallServerLabel(providerStatus.activeTelephonyProvider)} (${providerStatus.fromNumber})`
              : providerStatus?.selectedTelephonyProvider
                ? `${formatCallServerLabel(providerStatus.selectedTelephonyProvider)} (setup required)`
                : 'Not configured'}
          </p>
          <p className="text-xs text-slate-500 leading-relaxed">
            Call Server 1:{' '}
            {providerStatus?.telnyxConfigured
              ? `Ready (${providerStatus.telnyxFromNumber}${providerStatus.telnyxConnectionSource === 'auto' ? ' · Auto-linked' : ''})`
              : providerStatus?.telnyxSmsConfigured
                ? 'API + Number set (needs Call Control App)'
                : 'Not set'}{' '}
            · Call Server 2:{' '}
            {providerStatus?.twilioConfigured ? `Ready (${providerStatus.twilioFromNumber})` : 'Not set'}{' '}
            · Call Server 3:{' '}
            {providerStatus?.signalwireConfigured
              ? `Ready (${providerStatus.signalwireFromNumber})`
              : 'Not set'}
          </p>
          {providerStatus?.telnyxSmsConfigured && !providerStatus?.telnyxConnectionIdConfigured && onAutoSetupTelnyx && (
            <div className="pt-1 space-y-1.5">
              <button
                type="button"
                disabled={Boolean(settingUpTelnyx)}
                onClick={async () => {
                  setTelnyxSetupMsg(null);
                  const res = await onAutoSetupTelnyx();
                  setTelnyxSetupMsg(
                    res.ok
                      ? {
                          tone: 'ok',
                          text: res.connectionId
                            ? `Voice App ready (ID: ${res.connectionId})`
                            : 'Call Server 1 Voice App linked.',
                        }
                      : { tone: 'err', text: res.error || 'Auto-setup failed.' },
                  );
                }}
                className="px-2.5 py-1 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded-md transition-colors"
              >
                {settingUpTelnyx ? 'Linking Voice App...' : 'Auto-Create & Link Voice App'}
              </button>
              {telnyxSetupMsg && (
                <p
                  className={`text-[11px] ${
                    telnyxSetupMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                  }`}
                >
                  {telnyxSetupMsg.text}
                </p>
              )}
            </div>
          )}
          {providerStatus?.telnyxConfigured &&
            providerStatus?.telnyxOutboundProfileAssigned === false &&
            onAttachTelnyxOutboundProfile && (
              <div className="pt-1 space-y-1.5">
                <p className="text-[11px] text-amber-800">
                  Needs Outbound Voice Profile attached to Call Server 1 Voice App:
                </p>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={telnyxProfileIdInput}
                    onChange={(e) => setTelnyxProfileIdInput(e.target.value)}
                    placeholder="Outbound Profile ID (optional)"
                    className="flex-1 min-w-0 h-7 px-2 text-[11px] font-mono bg-slate-50 border border-slate-300 rounded text-slate-900 focus:outline-none focus:ring-1 focus:ring-teal-700"
                  />
                  <button
                    type="button"
                    disabled={Boolean(settingUpTelnyx)}
                    onClick={async () => {
                      setTelnyxSetupMsg(null);
                      const res = await onAttachTelnyxOutboundProfile(telnyxProfileIdInput);
                      if (res.ok) {
                        setTelnyxProfileIdInput('');
                        setTelnyxSetupMsg({
                          tone: 'ok',
                          text: `Outbound Voice Profile attached (${res.outboundProfileId || 'ready'}).`,
                        });
                      } else {
                        setTelnyxSetupMsg({
                          tone: 'err',
                          text: res.error || 'Could not attach Outbound Profile.',
                        });
                      }
                    }}
                    className="h-7 px-2.5 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded transition-colors whitespace-nowrap shrink-0"
                  >
                    {settingUpTelnyx ? 'Attaching...' : 'Attach Profile'}
                  </button>
                </div>
                {telnyxSetupMsg && (
                  <p
                    className={`text-[11px] ${
                      telnyxSetupMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                    }`}
                  >
                    {telnyxSetupMsg.text}
                  </p>
                )}
              </div>
            )}
          {providerStatus?.signalwireConfigured && onVerifySignalWire && (
            <div className="pt-1 space-y-1.5">
              <button
                type="button"
                disabled={verifyingSignalwire}
                onClick={async () => {
                  setVerifyingSignalwire(true);
                  setSignalwireVerifyMsg(null);
                  try {
                    const res = await onVerifySignalWire();
                    setSignalwireVerifyMsg(
                      res.ok
                        ? {
                            tone: 'ok',
                            text: res.message || 'Call Server 3 credentials verified.',
                          }
                        : {
                            tone: 'err',
                            text: res.error || 'Call Server 3 authentication failed.',
                          },
                    );
                  } finally {
                    setVerifyingSignalwire(false);
                  }
                }}
                className="px-2.5 py-1 text-[11px] font-medium bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 rounded-md transition-colors"
              >
                {verifyingSignalwire ? 'Verifying Server 3...' : 'Verify Call Server 3'}
              </button>
              {signalwireVerifyMsg && (
                <p
                  className={`text-[11px] leading-relaxed ${
                    signalwireVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                  }`}
                >
                  {signalwireVerifyMsg.text}
                </p>
              )}
            </div>
          )}
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
          <div>
            <p className="text-xs font-medium text-slate-500">Cloned Voice Engine</p>
            <p className="text-lg font-semibold text-slate-900 mt-1">
              {formatVoiceEngineLabel(providerStatus?.activeVoiceProvider || 'gemini-voice-design')}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {providerStatus?.voiceCloneConfigured
                ? 'Custom voice cloning active'
                : 'Standard Voice Engine active until a HD/Ultra key is added'}
            </p>
          </div>
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <div className="space-y-1.5">
              <p className="text-xs text-slate-600">
                Streaming STT:{' '}
                <span className="font-medium text-slate-900">
                  {providerStatus?.deepgramConfigured ? 'Ready (~150ms)' : 'Not set'}
                </span>
              </p>
              {providerStatus?.deepgramConfigured && onVerifyDeepgram && (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={verifyingDeepgram}
                    onClick={async () => {
                      setVerifyingDeepgram(true);
                      setDeepgramVerifyMsg(null);
                      try {
                        const res = await onVerifyDeepgram();
                        setDeepgramVerifyMsg(
                          res.ok
                            ? {
                                tone: 'ok',
                                text: res.message || 'Streaming STT node ready.',
                              }
                            : { tone: 'err', text: res.error || 'Streaming STT check failed.' },
                        );
                      } finally {
                        setVerifyingDeepgram(false);
                      }
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-50 rounded-md transition-colors"
                  >
                    {verifyingDeepgram ? 'Testing STT...' : 'Verify Streaming STT'}
                  </button>
                  {deepgramVerifyMsg && (
                    <p
                      className={`text-[11px] leading-relaxed ${
                        deepgramVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {deepgramVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <p className="text-xs text-slate-600">
                Seed-VC / RVC Stream:{' '}
                <span className="font-medium text-slate-900">
                  {providerStatus?.seedVcConfigured || providerStatus?.rvcConfigured ? 'Ready' : 'Not set'}
                </span>
              </p>
              {(providerStatus?.seedVcConfigured || providerStatus?.rvcConfigured) && onVerifyRvc && (
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={verifyingRvc}
                    onClick={async () => {
                      setVerifyingRvc(true);
                      setRvcVerifyMsg(null);
                      try {
                        const res = await onVerifyRvc();
                        setRvcVerifyMsg(
                          res.ok
                            ? { tone: 'ok', text: res.message || 'Voice worker WebSocket connected.' }
                            : { tone: 'err', text: res.error || 'Voice worker connection failed.' },
                        );
                      } finally {
                        setVerifyingRvc(false);
                      }
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 rounded-md transition-colors"
                  >
                    {verifyingRvc ? 'Testing Voice Worker...' : 'Verify Voice Worker'}
                  </button>
                  {rvcVerifyMsg && (
                    <p
                      className={`text-[11px] leading-relaxed ${
                        rvcVerifyMsg.tone === 'ok' ? 'text-emerald-700' : 'text-red-600'
                      }`}
                    >
                      {rvcVerifyMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-teal-700" />
              Cheapest Stack Monthly Estimator
            </h2>
            <p className="text-sm text-slate-500">
              Compare monthly costs across providers for your staff’s call minutes and SMS volume.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 p-4 rounded-xl bg-slate-50 border border-slate-200">
          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly Call Minutes</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlyMinutes.toLocaleString()} min
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={10000}
              step={100}
              value={monthlyMinutes}
              onChange={(e) => setMonthlyMinutes(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>

          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly SMS Sent + Received</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlySms.toLocaleString()} SMS
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={20000}
              step={100}
              value={monthlySms}
              onChange={(e) => setMonthlySms(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Stack Combination</th>
                <th className="py-2.5 px-4">Call Rate</th>
                <th className="py-2.5 px-4">Cloned Voice TTS</th>
                <th className="py-2.5 px-4">SMS Rate</th>
                <th className="py-2.5 pl-4 text-right">Est. Monthly Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {stackComparisons.map((row, idx) => (
                <tr key={row.name} className={idx === 1 ? 'bg-teal-50/50' : ''}>
                  <td className="py-3 pr-4">
                    <div className="font-medium text-slate-900">{row.name}</div>
                    <div className="text-xs text-slate-500">{row.fit}</div>
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.callRate}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.voiceRate}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.smsRate}
                  </td>
                  <td className="py-3 pl-4 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                    ${row.monthlyTotal.toFixed(2)} / mo
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
