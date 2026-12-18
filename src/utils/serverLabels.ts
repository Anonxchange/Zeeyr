export function formatCallServerLabel(provider?: string | null): string {
  switch ((provider || '').trim().toLowerCase()) {
    case 'telnyx':
      return 'Call Server 1';
    case 'twilio':
      return 'Call Server 2';
    case 'signalwire':
      return 'Call Server 3';
    case 'browser-audio':
    case 'local-preview':
      return 'Audio Test';
    case 'sandbox':
    case 'local-log':
    case 'webhook-test':
      return 'Local Log';
    default:
      return provider || 'Call Server';
  }
}

export function formatVoiceEngineLabel(provider?: string | null): string {
  switch ((provider || '').trim().toLowerCase()) {
    case 'fish-audio':
      return 'Voice Engine HD';
    case 'cartesia':
      return 'Voice Engine Ultra';
    case 'elevenlabs':
      return 'Voice Engine Studio';
    case 'self-hosted':
      return 'Voice Engine Dedicated';
    case 'gemini-voice-design':
      return 'Standard Voice Engine';
    default:
      return provider || 'Voice Engine';
  }
}
