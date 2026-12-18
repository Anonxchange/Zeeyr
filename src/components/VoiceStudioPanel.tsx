import { useEffect, useRef, useState } from 'react';
import {
  Mic,
  Square,
  Upload,
  Play,
  Plus,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Volume2,
  Check,
  ShieldCheck,
  RefreshCw,
} from 'lucide-react';
import type {
  BaseVoiceName,
  ClonedVoice,
  ProviderStatus,
  VoiceScript,
  WorkspaceConfig,
} from '../types';
import { blobToBase64, decodeBase64ToBytes, readJsonResponse } from '../utils/http';
import { formatVoiceEngineLabel } from '../utils/serverLabels';

interface VoiceStudioPanelProps {
  isOwner: boolean;
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  clonedVoices: ClonedVoice[];
  scripts: VoiceScript[];
  getToken: () => Promise<string>;
  onSaveVoiceProfile: (patch: Partial<WorkspaceConfig>) => Promise<void>;
  onSelectClonedVoice: (voice: ClonedVoice) => Promise<void>;
  onDeleteClonedVoice: (voiceDocId: string) => Promise<void>;
  onCreateScript: (script: {
    title: string;
    category: VoiceScript['category'];
    text: string;
  }) => Promise<void>;
  onDeleteScript: (scriptId: string) => Promise<void>;
  onRefreshWorkspace: () => Promise<void>;
}

interface VerificationChallenge {
  voiceId: string;
  voiceName: string;
  challengeId: string;
  phrase: string;
  consentStatement: string;
  expiresAt: string;
}

export function VoiceStudioPanel({
  isOwner,
  workspace,
  providerStatus,
  clonedVoices,
  scripts,
  getToken,
  onSaveVoiceProfile,
  onSelectClonedVoice,
  onDeleteClonedVoice,
  onCreateScript,
  onDeleteScript,
  onRefreshWorkspace,
}: VoiceStudioPanelProps) {
  const [voiceName, setVoiceName] = useState(workspace?.voiceName || 'My Cloned Voice');
  const [stylePrompt, setStylePrompt] = useState(
    workspace?.voiceStylePrompt || 'Warm, confident, conversational tone',
  );
  const [baseVoiceName, setBaseVoiceName] = useState<BaseVoiceName>(
    workspace?.baseVoiceName || 'Charon',
  );
  const [testPhrase, setTestPhrase] = useState(
    'Hello! Thanks for reaching out today. I am reviewing your details right now.',
  );

  const [recordingSample, setRecordingSample] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const [uploadingSample, setUploadingSample] = useState(false);

  const [challenge, setChallenge] = useState<VerificationChallenge | null>(null);
  const [loadingChallenge, setLoadingChallenge] = useState(false);
  const [consentChecked, setConsentChecked] = useState(false);
  const [recordingVerify, setRecordingVerify] = useState(false);
  const [verifySec, setVerifySec] = useState(0);
  const [verifyingSpeaker, setVerifyingSpeaker] = useState(false);

  const [synthesizing, setSynthesizing] = useState(false);
  const [switchingVoiceId, setSwitchingVoiceId] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [imgError, setImgError] = useState(false);

  const [scriptTitle, setScriptTitle] = useState('');
  const [scriptCategory, setScriptCategory] = useState<VoiceScript['category']>('greeting');
  const [scriptBody, setScriptBody] = useState('');
  const [savingScript, setSavingScript] = useState(false);

  const sampleRecorderRef = useRef<MediaRecorder | null>(null);
  const sampleChunksRef = useRef<Blob[]>([]);
  const sampleTimerRef = useRef<number | null>(null);

  const verifyRecorderRef = useRef<MediaRecorder | null>(null);
  const verifyChunksRef = useRef<Blob[]>([]);
  const verifyTimerRef = useRef<number | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewObjectUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!workspace) return;
    if (workspace.voiceName) setVoiceName(workspace.voiceName);
    if (workspace.voiceStylePrompt) setStylePrompt(workspace.voiceStylePrompt);
    if (workspace.baseVoiceName) setBaseVoiceName(workspace.baseVoiceName);
  }, [workspace]);

  useEffect(() => {
    return () => {
      if (sampleTimerRef.current) window.clearInterval(sampleTimerRef.current);
      if (verifyTimerRef.current) window.clearInterval(verifyTimerRef.current);
      if (previewObjectUrlRef.current) {
        URL.revokeObjectURL(previewObjectUrlRef.current);
        previewObjectUrlRef.current = null;
      }
    };
  }, []);

  const requestChallengeForVoice = async (voiceId: string, label: string) => {
    setErrorMsg('');
    setLoadingChallenge(true);
    try {
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(voiceId)}/challenge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await readJsonResponse<{
        challengeId?: string;
        phrase?: string;
        consentStatement?: string;
        expiresAt?: string;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.challengeId || !data.phrase) {
        throw new Error(data.error || 'Could not generate verification sentence.');
      }
      setChallenge({
        voiceId,
        voiceName: label,
        challengeId: data.challengeId,
        phrase: data.phrase,
        consentStatement:
          data.consentStatement ||
          'I confirm this is my own voice and I authorize Kall to convert my live speech into this voice during calls.',
        expiresAt: data.expiresAt || '',
      });
      setConsentChecked(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to request verification sentence.');
    } finally {
      setLoadingChallenge(false);
    }
  };

  const uploadSampleBlob = async (blob: Blob) => {
    setErrorMsg('');
    setStatusMsg('');
    setUploadingSample(true);
    try {
      const base64 = await blobToBase64(blob);
      const token = await getToken();
      const desiredLabel = voiceName.trim() || `My Voice ${clonedVoices.length + 1}`;
      const resp = await fetch('/api/voice/upload-sample', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: base64,
          mimeType: blob.type || 'audio/webm',
          voiceName: desiredLabel,
          baseVoiceName,
          stylePrompt: stylePrompt.trim(),
        }),
      });
      const data = await readJsonResponse<{
        voice?: ClonedVoice;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.voice) {
        throw new Error(data.error || 'Could not upload voice sample.');
      }

      await onRefreshWorkspace();
      setStatusMsg(
        `Sample saved privately for "${data.voice.name}" (no training needed). Complete the live speaker check below to unlock it.`,
      );
      await requestChallengeForVoice(data.voice.id, data.voice.name);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not upload voice sample.');
    } finally {
      setUploadingSample(false);
    }
  };

  const handleToggleSampleRecording = async () => {
    setErrorMsg('');
    if (recordingSample) {
      sampleRecorderRef.current?.stop();
      if (sampleTimerRef.current) window.clearInterval(sampleTimerRef.current);
      setRecordingSample(false);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const recorder = new MediaRecorder(stream);
      sampleChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) sampleChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(sampleChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size > 0) {
          void uploadSampleBlob(blob);
        }
      };
      sampleRecorderRef.current = recorder;
      recorder.start();
      setRecordSec(0);
      setRecordingSample(true);
      sampleTimerRef.current = window.setInterval(() => {
        setRecordSec((s) => s + 1);
      }, 1000);
    } catch {
      setErrorMsg('Microphone permission was denied or unavailable. Upload a WAV/MP3 sample instead.');
    }
  };

  const handleFileUpload = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 9 * 1024 * 1024) {
      setErrorMsg('Please upload an audio clip smaller than 9 MB (10–30 seconds works well).');
      return;
    }
    void uploadSampleBlob(file);
  };

  const submitLiveVerificationBlob = async (blob: Blob) => {
    if (!challenge) return;
    setErrorMsg('');
    setStatusMsg('');
    setVerifyingSpeaker(true);
    try {
      const base64 = await blobToBase64(blob);
      const token = await getToken();
      const resp = await fetch(`/api/voice/${encodeURIComponent(challenge.voiceId)}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          challengeId: challenge.challengeId,
          audioBase64: base64,
          mimeType: blob.type || 'audio/webm',
          consentAccepted: consentChecked,
        }),
      });
      const data = await readJsonResponse<{
        voice?: ClonedVoice;
        speakerSimilarityScore?: number;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.voice) {
        await onRefreshWorkspace();
        throw new Error(data.error || 'Live speaker verification failed.');
      }

      const simText =
        typeof data.speakerSimilarityScore === 'number'
          ? ` (match score ${(data.speakerSimilarityScore * 100).toFixed(0)}%)`
          : '';
      await onSelectClonedVoice(data.voice);
      await onRefreshWorkspace();
      setChallenge(null);
      setConsentChecked(false);
      setStatusMsg(
        `Verified "${data.voice.name}"${simText}, saved your consent record, and set it as your active call voice without training.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setVerifyingSpeaker(false);
    }
  };

  const handleToggleVerifyRecording = async () => {
    if (!challenge) return;
    setErrorMsg('');
    if (!consentChecked && !recordingVerify) {
      setErrorMsg('Please check the consent box before recording your verification sentence.');
      return;
    }
    if (recordingVerify) {
      verifyRecorderRef.current?.stop();
      if (verifyTimerRef.current) window.clearInterval(verifyTimerRef.current);
      setRecordingVerify(false);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const recorder = new MediaRecorder(stream);
      verifyChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) verifyChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(verifyChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size > 0) {
          void submitLiveVerificationBlob(blob);
        }
      };
      verifyRecorderRef.current = recorder;
      recorder.start();
      setVerifySec(0);
      setRecordingVerify(true);
      verifyTimerRef.current = window.setInterval(() => {
        setVerifySec((s) => s + 1);
      }, 1000);
    } catch {
      setErrorMsg('Microphone permission is required to read the verification sentence live.');
    }
  };

  const handlePreviewSynthesis = async () => {
    setErrorMsg('');
    setSynthesizing(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/voice/synthesize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text: testPhrase.trim(),
          voiceProvider: workspace?.voiceProvider || providerStatus?.activeVoiceProvider,
          voiceId: workspace?.voiceId,
          stylePrompt,
          baseVoiceName,
        }),
      });
      const data = await readJsonResponse<{
        audioBase64?: string;
        mimeType?: string;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.audioBase64) {
        throw new Error(data.error || 'Voice preview synthesis failed.');
      }
      const bytes = decodeBase64ToBytes(data.audioBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: data.mimeType || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      if (previewObjectUrlRef.current) {
        URL.revokeObjectURL(previewObjectUrlRef.current);
      }
      previewObjectUrlRef.current = url;
      if (audioRef.current) {
        audioRef.current.src = url;
        void audioRef.current.play().catch(() => {});
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Preview synthesis failed.');
    } finally {
      setSynthesizing(false);
    }
  };

  const handleSaveManualSettings = async () => {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await onSaveVoiceProfile({
        voiceName: voiceName.trim() || 'My Cloned Voice',
        voiceStylePrompt: stylePrompt.trim(),
        baseVoiceName,
      });
      setStatusMsg('Updated workspace fallback voice settings.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save voice settings.');
    }
  };

  const handleSwitchVoice = async (voice: ClonedVoice) => {
    setErrorMsg('');
    setStatusMsg('');
    setSwitchingVoiceId(voice.id);
    try {
      await onSelectClonedVoice(voice);
      setStatusMsg(`Switched active call voice to "${voice.name}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not switch voice.');
    } finally {
      setSwitchingVoiceId('');
    }
  };

  const handleAddScript = async () => {
    if (!scriptTitle.trim() || !scriptBody.trim()) return;
    setSavingScript(true);
    try {
      await onCreateScript({
        title: scriptTitle.trim(),
        category: scriptCategory,
        text: scriptBody.trim(),
      });
      setScriptTitle('');
      setScriptBody('');
    } finally {
      setSavingScript(false);
    }
  };

  return (
    <div className="space-y-6">
      <audio ref={audioRef} className="hidden" />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-center gap-4 border-b border-slate-100 pb-5">
            {!imgError ? (
              <img
                src="/src/assets/images/avatar_owner_voice_1796733443798.jpg"
                alt="Voice profile portrait"
                referrerPolicy="no-referrer"
                onError={() => setImgError(true)}
                className="w-16 h-16 rounded-xl object-cover border border-slate-200 shrink-0"
              />
            ) : (
              <div className="w-16 h-16 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 shrink-0">
                <Volume2 className="w-6 h-6" />
              </div>
            )}
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-slate-900">
                {workspace?.voiceName || 'My Verified Voice'}
              </h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Live Engine:{' '}
                {providerStatus?.seedVcConfigured
                  ? 'Seed-VC Zero-Shot GPU Worker Ready'
                  : formatVoiceEngineLabel(
                      workspace?.voiceProvider || providerStatus?.activeVoiceProvider || 'self-hosted',
                    )}{' '}
                · ID: <span className="font-mono text-xs">{workspace?.activeVoiceDocId || workspace?.voiceId || 'None selected'}</span>
              </p>
            </div>
          </div>

          {statusMsg && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Step 1: Upload Voice Sample (Zero-Shot / No Training Needed) */}
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Voice label
                </label>
                <input
                  type="text"
                  value={voiceName}
                  onChange={(e) => setVoiceName(e.target.value)}
                  placeholder="e.g. My Founder Voice"
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Fallback script voice
                </label>
                <select
                  value={baseVoiceName}
                  onChange={(e) => setBaseVoiceName(e.target.value as BaseVoiceName)}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                >
                  <option value="Charon">Charon (Deep &amp; steady)</option>
                  <option value="Puck">Puck (Crisp &amp; upbeat)</option>
                  <option value="Fenrir">Fenrir (Direct &amp; warm)</option>
                  <option value="Kore">Kore (Clear &amp; composed)</option>
                  <option value="Zephyr">Zephyr (Light &amp; friendly)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1.5">
                Delivery notes (optional)
              </label>
              <textarea
                rows={2}
                value={stylePrompt}
                onChange={(e) => setStylePrompt(e.target.value)}
                className="w-full p-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
              />
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Step 1: Record or Upload Your Voice Sample (No Training Required)
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Samples are stored in private storage tied strictly to your account. After uploading, verify your voice live in Step 2 before selecting it.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleToggleSampleRecording}
                  disabled={uploadingSample}
                  className={`h-10 px-4 inline-flex items-center gap-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                    recordingSample
                      ? 'bg-red-600 hover:bg-red-700 text-white'
                      : 'bg-teal-700 hover:bg-teal-800 text-white'
                  }`}
                >
                  {recordingSample ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  {recordingSample
                    ? `Stop & Save (${recordSec}s)`
                    : uploadingSample
                      ? 'Uploading Sample...'
                      : 'Record My Sample'}
                </button>

                <label className="h-10 px-4 inline-flex items-center gap-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer transition-colors whitespace-nowrap shrink-0">
                  <Upload className="w-4 h-4" />
                  Upload WAV / MP3
                  <input
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    onChange={(e) => handleFileUpload(e.target.files?.[0])}
                  />
                </label>

                {isOwner && (
                  <button
                    type="button"
                    onClick={handleSaveManualSettings}
                    className="h-10 px-3.5 text-sm font-medium text-slate-700 hover:text-slate-900 border border-slate-200 bg-white rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Save Fallback Notes
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Step 2: Random Sentence Challenge & Live Speaker Verification */}
          {challenge && (
            <div className="p-4 rounded-xl bg-teal-50/70 border border-teal-200 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-teal-950 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-teal-700" />
                    Step 2: Live Verification &amp; Consent for &ldquo;{challenge.voiceName}&rdquo;
                  </h3>
                  <p className="text-xs text-teal-900/80 mt-0.5">
                    Read the sentence below aloud into your microphone so we can confirm you match the uploaded sample.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={loadingChallenge || recordingVerify || verifyingSpeaker}
                  onClick={() => void requestChallengeForVoice(challenge.voiceId, challenge.voiceName)}
                  className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-teal-800 bg-white border border-teal-200 hover:bg-teal-50 rounded-md shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingChallenge ? 'animate-spin' : ''}`} />
                  New Sentence
                </button>
              </div>

              <div className="p-3 bg-white border border-teal-200 rounded-lg text-sm font-medium text-slate-900">
                &ldquo;{challenge.phrase}&rdquo;
              </div>

              <label className="flex items-start gap-2.5 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={(e) => setConsentChecked(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-teal-700 focus:ring-teal-600"
                />
                <span>{challenge.consentStatement}</span>
              </label>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleToggleVerifyRecording()}
                  disabled={verifyingSpeaker}
                  className={`h-10 px-4 inline-flex items-center gap-2 text-sm font-semibold rounded-lg transition-colors ${
                    recordingVerify
                      ? 'bg-red-600 hover:bg-red-700 text-white'
                      : 'bg-slate-900 hover:bg-slate-800 text-white disabled:opacity-50'
                  }`}
                >
                  {recordingVerify ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  {recordingVerify
                    ? `Stop & Verify (${verifySec}s)`
                    : verifyingSpeaker
                      ? 'Checking Speaker Match...'
                      : 'Record Sentence Live'}
                </button>
              </div>
            </div>
          )}

          <div className="border-t border-slate-100 pt-4 space-y-3">
            <label className="block text-xs font-medium text-slate-600">
              Test &amp; hear fallback preset voice
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={testPhrase}
                onChange={(e) => setTestPhrase(e.target.value)}
                className="flex-1 h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
              <button
                type="button"
                onClick={handlePreviewSynthesis}
                disabled={synthesizing || !testPhrase.trim()}
                className="h-10 px-4 inline-flex items-center justify-center gap-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                {synthesizing ? 'Synthesizing...' : 'Play Preview'}
              </button>
            </div>
          </div>
        </section>

        <div className="lg:col-span-5 space-y-6">
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Your Private Voices</h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Only you can select or delete your uploaded voices ({clonedVoices.length}). Voices require live speaker verification &amp; consent before calls.
              </p>
            </div>

            {clonedVoices.length === 0 ? (
              <div className="py-6 px-4 text-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-xl">
                No voices uploaded yet. Record or upload a sample on the left to get started.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 max-h-[320px] overflow-y-auto">
                {clonedVoices.map((voice) => {
                  const isActive = workspace?.activeVoiceDocId === voice.id;
                  const isVerified =
                    voice.verificationStatus === 'verified' && Boolean(voice.consentAccepted);
                  const statusLabel = isVerified
                    ? `Verified${
                        typeof voice.speakerSimilarityScore === 'number'
                          ? ` (${(voice.speakerSimilarityScore * 100).toFixed(0)}%)`
                          : ''
                      }`
                    : voice.verificationStatus === 'rejected'
                      ? 'Verification Failed — Retry'
                      : 'Needs Live Verification';

                  return (
                    <div
                      key={voice.id}
                      className="py-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                          <span className="truncate">{voice.name}</span>
                        </div>
                        <div
                          className={`text-xs mt-0.5 ${
                            isVerified
                              ? 'text-emerald-700 font-medium'
                              : voice.verificationStatus === 'rejected'
                                ? 'text-red-600 font-medium'
                                : 'text-amber-700 font-medium'
                          }`}
                        >
                          {statusLabel}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!isVerified ? (
                          <button
                            type="button"
                            disabled={loadingChallenge}
                            onClick={() => void requestChallengeForVoice(voice.id, voice.name)}
                            className="h-8 px-3 text-xs font-medium text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Verify Now
                          </button>
                        ) : isActive ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg whitespace-nowrap">
                            <Check className="w-3 h-3" />
                            Active
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={switchingVoiceId === voice.id}
                            onClick={() => void handleSwitchVoice(voice)}
                            className="h-8 px-3 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                          >
                            {switchingVoiceId === voice.id ? 'Switching...' : 'Use Voice'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void onDeleteClonedVoice(voice.id)}
                          title="Delete voice and stored audio files"
                          className="p-1.5 text-slate-400 hover:text-red-600 rounded-md transition-colors shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Quick-Speak Scripts</h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Saved phrases staff can trigger in one click during active calls.
              </p>
            </div>

            <div className="space-y-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  value={scriptTitle}
                  onChange={(e) => setScriptTitle(e.target.value)}
                  placeholder="Script title (e.g. Confirm 2 PM)"
                  className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
                <select
                  value={scriptCategory}
                  onChange={(e) => setScriptCategory(e.target.value as VoiceScript['category'])}
                  className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                >
                  <option value="greeting">Greeting</option>
                  <option value="appointment">Appointment</option>
                  <option value="follow-up">Follow-up</option>
                  <option value="billing">Billing</option>
                  <option value="support">Support</option>
                </select>
              </div>
              <textarea
                rows={2}
                value={scriptBody}
                onChange={(e) => setScriptBody(e.target.value)}
                placeholder="Exact words to speak..."
                className="w-full p-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
              />
              <button
                type="button"
                onClick={handleAddScript}
                disabled={savingScript || !scriptTitle.trim() || !scriptBody.trim()}
                className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                {savingScript ? 'Saving...' : 'Add Script'}
              </button>
            </div>

            <div className="divide-y divide-slate-100 max-h-[280px] overflow-y-auto">
              {scripts.length === 0 ? (
                <p className="text-sm text-slate-500 py-6 text-center">No scripts added yet.</p>
              ) : (
                scripts.map((sc) => (
                  <div key={sc.id} className="py-3 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                        <span className="truncate">{sc.title}</span>
                        <span className="text-xs font-normal text-slate-400">· {sc.category}</span>
                      </div>
                      <p className="text-xs text-slate-600 mt-0.5">{sc.text}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onDeleteScript(sc.id)}
                      className="p-1.5 text-slate-400 hover:text-red-600 rounded-md transition-colors shrink-0"
                      title="Delete script"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
