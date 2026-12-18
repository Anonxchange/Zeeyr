import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  Download,
  Phone,
  RefreshCw,
  Search,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import type {
  AvailablePhoneNumber,
  CallLog,
  CarrierBalanceSnapshot,
  OwnedPhoneNumber,
  ProviderStatus,
  SelectableTelephonyCarrier,
  SmsMessage,
  WorkspaceConfig,
} from '../types';
import { readJsonResponse } from '../utils/http';
import { formatCallServerLabel } from '../utils/serverLabels';

interface NumbersBalancePanelProps {
  isOwner: boolean;
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  ownedNumbers: OwnedPhoneNumber[];
  callLogs: CallLog[];
  smsMessages: SmsMessage[];
  carrierBalances?: CarrierBalanceSnapshot | null;
  onRefreshBalances?: () => Promise<CarrierBalanceSnapshot | null | void>;
  onRefreshWorkspace?: () => Promise<void>;
  getToken: () => Promise<string>;
  onSelectActiveNumber: (phoneNumber: string, provider?: SelectableTelephonyCarrier) => Promise<void>;
  onReleaseNumber: (numberId: string, phoneNumber: string) => Promise<void>;
}

interface CarrierOwnedNumber {
  phoneNumber: string;
  friendlyName: string;
  provider: SelectableTelephonyCarrier;
  providerNumberId: string;
  voiceEnabled: boolean;
  smsEnabled: boolean;
}

export function NumbersBalancePanel({
  isOwner,
  workspace,
  providerStatus,
  ownedNumbers,
  callLogs,
  smsMessages,
  carrierBalances,
  onRefreshBalances,
  onRefreshWorkspace,
  getToken,
  onSelectActiveNumber,
  onReleaseNumber,
}: NumbersBalancePanelProps) {
  const defaultCarrier: SelectableTelephonyCarrier =
    providerStatus?.selectedTelephonyProvider ||
    providerStatus?.activeTelephonyProvider ||
    (workspace?.telephonyProvider === 'twilio' || workspace?.telephonyProvider === 'signalwire'
      ? workspace.telephonyProvider
      : 'telnyx');

  const [carrier, setCarrier] = useState<SelectableTelephonyCarrier>(defaultCarrier);
  const [country, setCountry] = useState('US');
  const [regionFilter, setRegionFilter] = useState('');
  const [numberType, setNumberType] = useState<'local' | 'tollfree'>('local');
  const [areaCode, setAreaCode] = useState('');
  const [contains, setContains] = useState('');

  const [localBalanceData, setLocalBalanceData] = useState<CarrierBalanceSnapshot | null>(
    carrierBalances || null,
  );
  const [loadingBalance, setLoadingBalance] = useState(false);

  const [searchingNumbers, setSearchingNumbers] = useState(false);
  const [searchResults, setSearchResults] = useState<AvailablePhoneNumber[]>([]);
  const [buyingPhone, setBuyingPhone] = useState('');

  const [loadingCarrierOwned, setLoadingCarrierOwned] = useState(false);
  const [carrierOwned, setCarrierOwned] = useState<CarrierOwnedNumber[]>([]);
  const [importingPhone, setImportingPhone] = useState('');

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (carrierBalances) {
      setLocalBalanceData(carrierBalances);
    }
  }, [carrierBalances]);

  const balanceData = localBalanceData || carrierBalances || null;

  const fetchBalances = useCallback(async () => {
    setLoadingBalance(true);
    try {
      if (onRefreshBalances) {
        const refreshed = await onRefreshBalances();
        if (refreshed) {
          setLocalBalanceData(refreshed);
          return;
        }
      }
      const token = await getToken();
      const resp = await fetch('/api/billing/balance', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.ok) {
        setLocalBalanceData(await readJsonResponse<CarrierBalanceSnapshot>(resp));
      }
    } catch {
      // ignore transient network check error
    } finally {
      setLoadingBalance(false);
    }
  }, [getToken, onRefreshBalances]);

  useEffect(() => {
    if (!balanceData) {
      void fetchBalances();
    }
  }, [balanceData, fetchBalances]);

  const activeOwnedNumbers = useMemo(
    () => ownedNumbers.filter((n) => n.status === 'active'),
    [ownedNumbers],
  );

  const trackedUsageCents = useMemo(() => {
    const callCents = callLogs.reduce((sum, c) => sum + (Number(c.estimatedCostCents) || 0), 0);
    const smsCents = smsMessages.reduce((sum, s) => sum + (Number(s.costCents) || 0), 0);
    const numbersMonthlyCents = activeOwnedNumbers.reduce(
      (sum, n) => sum + (Number(n.monthlyCostCents) || 0),
      0,
    );
    return {
      callCents,
      smsCents,
      numbersMonthlyCents,
      totalCents: callCents + smsCents + numbersMonthlyCents,
    };
  }, [callLogs, smsMessages, activeOwnedNumbers]);

  const activeCallerId = workspace?.phoneNumber || providerStatus?.fromNumber || '';

  const handleSearchNumbers = async () => {
    setErrorMsg('');
    setStatusMsg('');
    setSearchingNumbers(true);
    try {
      const token = await getToken();
      const params = new URLSearchParams({
        provider: carrier,
        country,
        numberType,
      });
      if (regionFilter.trim()) params.set('region', regionFilter.trim().toUpperCase());
      if (areaCode.trim()) params.set('areaCode', areaCode.trim());
      if (contains.trim()) params.set('contains', contains.trim());

      const resp = await fetch(`/api/numbers/search?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        results?: AvailablePhoneNumber[];
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not search available numbers.');
      }
      setSearchResults(data.results || []);
      if ((data.results || []).length === 0) {
        setStatusMsg('No matching numbers found. Try clearing the area code or digits filter.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Number search failed.');
    } finally {
      setSearchingNumbers(false);
    }
  };

  const handlePurchase = async (item: AvailablePhoneNumber) => {
    if (!isOwner) {
      setErrorMsg('Only the workspace owner can purchase new phone numbers.');
      return;
    }
    setErrorMsg('');
    setStatusMsg('');
    setBuyingPhone(item.phoneNumber);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/buy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phoneNumber: item.phoneNumber,
          provider: item.provider,
          friendlyName: `${workspace?.name || 'RelayTone'} ${item.region}`,
          monthlyCostCents: item.monthlyCostCents,
        }),
      });
      const data = await readJsonResponse<{
        phoneNumber?: string;
        friendlyName?: string;
        provider?: SelectableTelephonyCarrier;
        providerNumberId?: string;
        monthlyCostCents?: number;
        voiceEnabled?: boolean;
        smsEnabled?: boolean;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.phoneNumber) {
        throw new Error(data.error || 'Could not purchase phone number.');
      }

      await onRefreshWorkspace?.();
      setSearchResults((prev) => prev.filter((n) => n.phoneNumber !== item.phoneNumber));
      setStatusMsg(
        `Purchased ${data.phoneNumber} on ${formatCallServerLabel(data.provider || item.provider)} and set it as your active Caller ID.`,
      );
      void fetchBalances();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Number purchase failed.');
    } finally {
      setBuyingPhone('');
    }
  };

  const handleLoadCarrierOwned = async () => {
    setErrorMsg('');
    setStatusMsg('');
    setLoadingCarrierOwned(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/owned', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        numbers?: CarrierOwnedNumber[];
        owned?: CarrierOwnedNumber[];
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not fetch call server numbers.');
      }
      const existingSet = new Set(activeOwnedNumbers.map((n) => n.phoneNumber));
      const unclaimed = (data.numbers || data.owned || []).filter(
        (n) => !existingSet.has(n.phoneNumber),
      );
      setCarrierOwned(unclaimed);
      if (unclaimed.length === 0) {
        setStatusMsg('All connected call server numbers are already claimed in this workspace.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not fetch call server numbers.');
    } finally {
      setLoadingCarrierOwned(false);
    }
  };

  const handleImportCarrierNumber = async (item: CarrierOwnedNumber) => {
    if (!isOwner) return;
    setErrorMsg('');
    setStatusMsg('');
    setImportingPhone(item.phoneNumber);
    try {
      const token = await getToken();
      const resp = await fetch('/api/numbers/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          phoneNumber: item.phoneNumber,
          friendlyName: item.friendlyName || item.phoneNumber,
          provider: item.provider,
          providerNumberId: item.providerNumberId,
          monthlyCostCents: item.provider === 'signalwire' ? 85 : 100,
          voiceEnabled: item.voiceEnabled,
          smsEnabled: item.smsEnabled,
        }),
      });
      const data = await readJsonResponse<{ error?: string }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to claim number.');
      }
      await onRefreshWorkspace?.();
      setCarrierOwned((prev) => prev.filter((n) => n.phoneNumber !== item.phoneNumber));
      setStatusMsg(`Imported ${item.phoneNumber} into your workspace and set it as active Caller ID.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to claim number.');
    } finally {
      setImportingPhone('');
    }
  };

  const activeServerKey: SelectableTelephonyCarrier =
    providerStatus?.activeTelephonyProvider ||
    providerStatus?.selectedTelephonyProvider ||
    defaultCarrier;
  const activeServerBalInfo = balanceData?.carriers?.[activeServerKey];
  const fallbackBalEntry = (['telnyx', 'twilio', 'signalwire'] as const)
    .map((k) => ({ key: k, info: balanceData?.carriers?.[k] }))
    .find((entry) => entry.info?.balance !== undefined && Number.isFinite(Number(entry.info.balance)));
  const resolvedBalKey =
    activeServerBalInfo?.balance !== undefined && Number.isFinite(Number(activeServerBalInfo.balance))
      ? activeServerKey
      : fallbackBalEntry?.key || activeServerKey;
  const resolvedBalInfo = balanceData?.carriers?.[resolvedBalKey];
  const hasLiveNumericBalance =
    resolvedBalInfo?.balance !== undefined && Number.isFinite(Number(resolvedBalInfo.balance));

  return (
    <div className="space-y-6">
      {statusMsg && (
        <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-900">
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-emerald-700" />
          <span>{statusMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-900">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-700" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Top Row: Live Account Summary + Carrier Account Balances */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Account &amp; Usage</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Live server funds and tracked usage for <strong>{workspace?.name || 'your workspace'}</strong>.
              </p>
            </div>
            <CreditCard className="w-5 h-5 text-teal-700 shrink-0" />
          </div>

          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex items-baseline justify-between gap-4">
            <div>
              <span className="text-xs font-medium text-slate-500">
                {hasLiveNumericBalance
                  ? `${formatCallServerLabel(resolvedBalKey)} Balance`
                  : `${formatCallServerLabel(activeServerKey)} Status`}
              </span>
              {loadingBalance && !balanceData ? (
                <div className="text-lg font-semibold text-slate-500 mt-1">Checking...</div>
              ) : hasLiveNumericBalance && resolvedBalInfo ? (
                <div className="text-3xl font-bold tracking-tight text-slate-900 font-mono tabular-nums mt-0.5">
                  {resolvedBalInfo.currency === 'USD' ? '$' : `${resolvedBalInfo.currency || ''} `}
                  {Number(resolvedBalInfo.balance).toFixed(2)}
                </div>
              ) : (
                <div className="text-sm font-semibold text-emerald-700 mt-1">
                  {activeServerBalInfo?.configured
                    ? activeServerBalInfo.error
                      ? 'Check server connection'
                      : 'Active (wallet balance API not enabled)'
                    : 'Not connected'}
                </div>
              )}
            </div>
            <div className="text-right">
              <span className="text-xs text-slate-500">Active Caller ID</span>
              <div className="text-xs font-mono tabular-nums font-medium text-slate-800 mt-0.5">
                {activeCallerId || 'No number set'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5 text-xs">
            <div className="p-2.5 rounded-lg border border-slate-200">
              <div className="text-slate-500">Calls Spend</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                ${(trackedUsageCents.callCents / 100).toFixed(2)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg border border-slate-200">
              <div className="text-slate-500">SMS Spend</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                ${(trackedUsageCents.smsCents / 100).toFixed(2)}
              </div>
            </div>
            <div className="p-2.5 rounded-lg border border-slate-200">
              <div className="text-slate-500">Numbers / mo</div>
              <div className="font-mono tabular-nums font-semibold text-slate-900 mt-0.5">
                ${(trackedUsageCents.numbersMonthlyCents / 100).toFixed(2)}
              </div>
            </div>
          </div>
        </section>

        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Live Server Balances</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Real-time wallet balances fetched from your connected call servers.
              </p>
            </div>
            <button
              type="button"
              disabled={loadingBalance}
              onClick={() => void fetchBalances()}
              className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingBalance ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {(['telnyx', 'twilio', 'signalwire'] as const).map((key) => {
              const info = balanceData?.carriers?.[key];
              const label = formatCallServerLabel(key);
              const isConfigured = Boolean(info?.configured);
              return (
                <div
                  key={key}
                  className="p-4 rounded-xl border border-slate-200 bg-slate-50/60 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">{label}</span>
                    <span
                      className={`text-[11px] font-medium ${
                        isConfigured && !info?.error
                          ? 'text-emerald-700'
                          : isConfigured
                            ? 'text-amber-700'
                            : 'text-slate-400'
                      }`}
                    >
                      {isConfigured && !info?.error ? 'Ready' : isConfigured ? 'Attention' : 'Standby'}
                    </span>
                  </div>
                  {!isConfigured ? (
                    <p className="text-xs text-slate-500 pt-1">Not configured</p>
                  ) : info?.error ? (
                    <p className="text-xs text-amber-700 pt-1 break-words">{info.error}</p>
                  ) : info?.balance !== undefined ? (
                    <div className="pt-1">
                      <div className="text-xl font-bold font-mono tabular-nums text-slate-900">
                        {info.currency === 'USD' ? '$' : `${info.currency || ''} `}
                        {Number(info.balance).toFixed(2)}
                      </div>
                      {info.availableCredit && (
                        <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                          Avail credit: ${Number(info.availableCredit).toFixed(2)}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="pt-1 text-xs font-medium text-emerald-700 capitalize">
                      {info?.status || 'Connected'}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Owned Phone Numbers in This Workspace */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Your Workspace Phone Numbers</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Only numbers assigned to this workspace are used as your Caller ID and inbound routing lines.
            </p>
          </div>
          {isOwner && (
            <button
              type="button"
              disabled={loadingCarrierOwned}
              onClick={() => void handleLoadCarrierOwned()}
              className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              {loadingCarrierOwned ? 'Checking Servers...' : 'Check Existing Numbers'}
            </button>
          )}
        </div>

        {carrierOwned.length > 0 && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
            <div className="text-xs font-semibold text-slate-800">
              Unclaimed Numbers Found on Connected Call Servers
            </div>
            <div className="divide-y divide-slate-200">
              {carrierOwned.map((item) => (
                <div
                  key={`${item.provider}_${item.phoneNumber}`}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <span className="text-sm font-mono tabular-nums font-medium text-slate-900">
                      {item.phoneNumber}
                    </span>
                    <span className="ml-2 text-xs text-slate-500">
                      · {formatCallServerLabel(item.provider)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={importingPhone === item.phoneNumber}
                    onClick={() => void handleImportCarrierNumber(item)}
                    className="h-8 px-3 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0"
                  >
                    {importingPhone === item.phoneNumber ? 'Claiming...' : 'Claim for Workspace'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeOwnedNumbers.length === 0 ? (
          <div className="py-8 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-xl">
            No numbers purchased in this workspace yet. Search and buy a dedicated local number below.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Phone Number</th>
                  <th className="py-2.5 pr-4">Call Server</th>
                  <th className="py-2.5 pr-4">Capabilities</th>
                  <th className="py-2.5 pr-4">Monthly</th>
                  <th className="py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {activeOwnedNumbers.map((num) => {
                  const isActiveLine = workspace?.phoneNumber === num.phoneNumber;
                  return (
                    <tr key={num.id}>
                      <td className="py-3 pr-4">
                        <div className="font-mono tabular-nums font-medium text-slate-900">
                          {num.phoneNumber}
                        </div>
                        {num.friendlyName && (
                          <div className="text-xs text-slate-500">{num.friendlyName}</div>
                        )}
                      </td>
                      <td className="py-3 pr-4 text-slate-700">
                        {formatCallServerLabel(num.telephonyProvider)}
                      </td>
                      <td className="py-3 pr-4 text-xs text-slate-600">
                        {[num.voiceEnabled ? 'Voice' : null, num.smsEnabled ? 'SMS' : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums text-slate-700">
                        ${(num.monthlyCostCents / 100).toFixed(2)}/mo
                      </td>
                      <td className="py-3 text-right space-x-2 whitespace-nowrap">
                        {isActiveLine ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 px-2.5 py-1 bg-emerald-50 border border-emerald-200 rounded-lg">
                            <Phone className="w-3 h-3" />
                            Active Line
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              void onSelectActiveNumber(num.phoneNumber, num.telephonyProvider)
                            }
                            className="h-8 px-3 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Set Active Line
                          </button>
                        )}
                        {isOwner && (
                          <button
                            type="button"
                            onClick={() => void onReleaseNumber(num.id, num.phoneNumber)}
                            title="Release from workspace"
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded-md transition-colors align-middle"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Buy a New Dedicated Number */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Buy a New Phone Number</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Search live inventory and provision a dedicated Voice + SMS number directly to your workspace.
            </p>
          </div>
          <ShoppingBag className="w-5 h-5 text-teal-700 shrink-0" />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Call Server</label>
            <select
              value={carrier}
              onChange={(e) => setCarrier(e.target.value as SelectableTelephonyCarrier)}
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              <option value="telnyx">Call Server 1</option>
              <option value="twilio">Call Server 2</option>
              <option value="signalwire">Call Server 3</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Country</label>
            <select
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              <option value="US">US (+1)</option>
              <option value="CA">CA (+1)</option>
              <option value="GB">UK (+44)</option>
              <option value="AU">AU (+61)</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">State / Region</label>
            <input
              type="text"
              value={regionFilter}
              onChange={(e) =>
                setRegionFilter(e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2))
              }
              placeholder="All (e.g. NY, TX)"
              className="w-full h-10 px-2.5 text-sm font-mono uppercase bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Number Type</label>
            <select
              value={numberType}
              onChange={(e) => setNumberType(e.target.value as 'local' | 'tollfree')}
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            >
              <option value="local">Local</option>
              <option value="tollfree">Toll-Free</option>
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Area Code</label>
            <input
              type="text"
              value={areaCode}
              onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="e.g. 415"
              className="w-full h-10 px-2.5 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1.5">Contains</label>
            <input
              type="text"
              value={contains}
              onChange={(e) => setContains(e.target.value.slice(0, 12))}
              placeholder="555 or WORD"
              className="w-full h-10 px-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
            />
          </div>

          <div className="sm:col-span-12 flex justify-end">
            <button
              type="button"
              disabled={searchingNumbers}
              onClick={() => void handleSearchNumbers()}
              className="h-10 px-5 inline-flex items-center justify-center gap-1.5 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className="w-4 h-4" />
              {searchingNumbers ? 'Searching Live Inventory...' : 'Search Live Numbers'}
            </button>
          </div>
        </div>

        {searchResults.length > 0 && (
          <div className="overflow-x-auto border-t border-slate-100 pt-3">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                  <th className="py-2.5 pr-4">Available Number</th>
                  <th className="py-2.5 pr-4">Region</th>
                  <th className="py-2.5 pr-4">Features</th>
                  <th className="py-2.5 pr-4">Monthly Rate</th>
                  <th className="py-2.5 text-right">Purchase</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {searchResults.map((item) => (
                  <tr key={item.phoneNumber}>
                    <td className="py-3 pr-4 font-mono tabular-nums font-semibold text-slate-900">
                      {item.phoneNumber}
                    </td>
                    <td className="py-3 pr-4 text-slate-600">{item.region}</td>
                    <td className="py-3 pr-4 text-xs text-slate-600">
                      {[item.voiceEnabled ? 'Voice' : null, item.smsEnabled ? 'SMS' : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </td>
                    <td className="py-3 pr-4 font-mono tabular-nums text-slate-700">
                      ${(item.monthlyCostCents / 100).toFixed(2)}/mo
                    </td>
                    <td className="py-3 text-right">
                      <button
                        type="button"
                        disabled={!isOwner || buyingPhone === item.phoneNumber}
                        onClick={() => void handlePurchase(item)}
                        className="h-8 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
                      >
                        {buyingPhone === item.phoneNumber ? 'Purchasing...' : 'Buy Number'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
