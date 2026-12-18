let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function unlockAudio(): void {
  getAudioContext();
}

/**
 * Plays realistic North American PSTN ringback tone (440 Hz + 480 Hz, 2s ON / 4s OFF).
 * Returns a stop() function to halt immediately when the call is answered or cancelled.
 */
export function startOutboundRingback(): () => void {
  const ctx = getAudioContext();
  if (!ctx) return () => {};

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeNodes: { osc1: OscillatorNode; osc2: OscillatorNode; gain: GainNode } | null = null;

  const stopCurrentBurst = () => {
    if (!activeNodes) return;
    const { osc1, osc2, gain } = activeNodes;
    activeNodes = null;
    try {
      const now = ctx.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
      osc1.stop(now + 0.04);
      osc2.stop(now + 0.04);
    } catch {
      // Ignore already-stopped oscillators
    }
  };

  const playBurst = () => {
    if (stopped) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();

    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(440, now);
    osc2.frequency.setValueAtTime(480, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.11, now + 0.03);
    gain.gain.setValueAtTime(0.11, now + 1.95);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 2.0);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 2.02);
    osc2.stop(now + 2.02);

    activeNodes = { osc1, osc2, gain };
    timer = setTimeout(() => {
      activeNodes = null;
      if (!stopped) {
        timer = setTimeout(playBurst, 3000);
      }
    }, 2000);
  };

  playBurst();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    stopCurrentBurst();
  };
}

/**
 * Plays an unmistakable incoming call ringtone (classic double-ring cadence).
 * Loops until answered, declined, or caller hangs up.
 */
export function startInboundRingtone(): () => void {
  const ctx = getAudioContext();
  if (!ctx) return () => {};

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const liveOscillators = new Set<OscillatorNode>();

  const scheduleRingChime = (offsetSec: number, durationSec: number) => {
    const start = ctx.currentTime + offsetSec;
    const end = start + durationSec;

    const oscA = ctx.createOscillator();
    const oscB = ctx.createOscillator();
    const gain = ctx.createGain();

    oscA.type = 'triangle';
    oscB.type = 'sine';
    oscA.frequency.setValueAtTime(659.25, start);
    oscB.frequency.setValueAtTime(880, start);

    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
    gain.gain.setValueAtTime(0.18, end - 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);

    oscA.connect(gain);
    oscB.connect(gain);
    gain.connect(ctx.destination);

    oscA.start(start);
    oscB.start(start);
    oscA.stop(end + 0.02);
    oscB.stop(end + 0.02);

    liveOscillators.add(oscA);
    liveOscillators.add(oscB);
    oscA.onended = () => {
      liveOscillators.delete(oscA);
      liveOscillators.delete(oscB);
    };
  };

  const playPattern = () => {
    if (stopped) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    // Crisp double-ring pattern: ring-ring ... pause
    scheduleRingChime(0, 0.32);
    scheduleRingChime(0.42, 0.32);
    timer = setTimeout(playPattern, 2200);
  };

  playPattern();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const osc of liveOscillators) {
      try {
        osc.stop();
      } catch {
        // Ignore
      }
    }
    liveOscillators.clear();
  };
}

/**
 * Plays a brief gentle disconnect tone when a call ends or is rejected.
 */
export function playHangupTone(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(480, now);
    osc.frequency.exponentialRampToValueAtTime(320, now + 0.22);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.09, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.26);
  } catch {
    // Ignore
  }
}

const DTMF_FREQS: Record<string, [number, number]> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
  '+': [941, 1336],
};

/**
 * Plays standard dual-tone multi-frequency (DTMF) keypad feedback tone.
 */
export function playDtmfTone(digit: string): void {
  const pair = DTMF_FREQS[digit];
  if (!pair) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    const oscLow = ctx.createOscillator();
    const oscHigh = ctx.createOscillator();
    const gain = ctx.createGain();

    oscLow.type = 'sine';
    oscHigh.type = 'sine';
    oscLow.frequency.setValueAtTime(pair[0], now);
    oscHigh.frequency.setValueAtTime(pair[1], now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.11, now + 0.012);
    gain.gain.setValueAtTime(0.11, now + 0.11);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

    oscLow.connect(gain);
    oscHigh.connect(gain);
    gain.connect(ctx.destination);

    oscLow.start(now);
    oscHigh.start(now);
    oscLow.stop(now + 0.15);
    oscHigh.stop(now + 0.15);
  } catch {
    // Ignore
  }
}

