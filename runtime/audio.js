// Shared by the workshop and the standalone WASM/itch audio backend.
globalThis.ChibiSfx = {
  mixGains(voices) {
    const effects = voices.filter(v => v && v.volume > 0 && v.foreground).length;
    const music = voices.filter(v => v && v.volume > 0 && !v.foreground).length;
    // Fixed headroom: no ducking or shared limiter reacts to another bus.
    return voices.map(v => !v || !v.volume ? 0 : .5 / (v.foreground ? effects : music) * (v.gain ?? 256) / 256);
  },
  createSource(context, hz, volume, noise, durationMs, waveform = Number(noise), musicTone = false) {
    const length = Math.max(1, Math.ceil(context.sampleRate * durationMs / 1000));
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    let phase = 0, state = 0xace1, frequency = Math.max(1, Math.min(20000, hz));
    const duty = musicTone ? .5 : Math.floor(volume * 1000 / 255) / 2000;
    const amplitude = musicTone ? volume / 255 : 1;
    for (let i = 0; i < length; i++) {
      if (waveform === 1 && Math.floor(i * 1000 / context.sampleRate) !== Math.floor((i - 1) * 1000 / context.sampleRate)) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        frequency = 180 + state % 5800;
      }
      phase = (phase + frequency / context.sampleRate) % 1;
      const wave = waveform === 2 ? 1 - 4 * Math.abs(phase - .5) : waveform === 3 ? (phase < .5 ? 1 : -1) : waveform === 4 ? 2 * phase - 1 : null;
      data[i] = volume === 0 || (waveform !== 1 && hz === 0) ? 0 : (wave === null ? (phase < duty ? 1 - duty : -duty) : wave * duty) * amplitude;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    return source;
  },
};

// Four-voice WebAudio backend, with legacy imports for archived runtimes.
(function () {
  "use strict";

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  let context = null;
  let masterVolume = 1;
  let masterGain = null;
  const voices = new Map();
  // Every ChibiCode target follows the Pico's one-PWM-output behaviour.
  const picoProfile = window.CHIBICODE_PICO_PROFILE === true || new URLSearchParams(location.search).get("profile") === "pico";
  let picoMusic = null;
  let picoMusicVoice = null;
  let picoEffect = null;
  let sfxKey = null;

  // A PC speaker renders PWM edges far more literally than the tiny Pico
  // buzzer. This gentle low-pass is the buzzer's mechanical roll-off: it
  // preserves the square-wave character while removing the harsh aliases.
  function connectSfx(source, gain, audio) {
    const filter = audio.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 5200;
    filter.Q.value = 0.7;
    source.connect(gain); gain.connect(filter); filter.connect(masterGain);
  }

  function sfxStep(hz, volume, noise, durationMs) {
    const key = `${hz}/${volume}/${noise}`;
    if (sfxKey === key) return;
    sfxKey = key;
    picoEffect = null;
    picoMusicVoice = null;
    const audio = getContext();
    // The Rust cursor owns each step's end. A longer loop avoids resetting a
    // non-integral square-wave phase every 33 ms, which was audible as clicks.
    const source = ChibiSfx.createSource(audio, hz, volume, !!noise, Math.max(2000, durationMs));
    source.loop = true;
    const gain = audio.createGain();
    connectSfx(source, gain, audio);
    startVoice(0, source, gain, 0);
  }

  function sfxEnd() {
    if (sfxKey === null) return;
    sfxKey = null;
    stopRawVoice(0);
    resumePicoMusic();
  }

  function applyMasterVolume() {
    if (masterGain) masterGain.gain.value = masterVolume;
  }

  function setMasterVolume(value) {
    masterVolume = Math.max(0, Math.min(Number(value) || 0, 1));
    applyMasterVolume();
  }

  function getContext() {
    if (context === null) context = new AudioContextClass();
    if (masterGain === null) {
      masterGain = context.createGain();
      masterGain.connect(context.destination);
      applyMasterVolume();
    }
    if (context.state === "suspended") context.resume().catch(() => {});
    return context;
  }

  function stopRawVoice(voice) {
    const active = voices.get(voice);
    if (!active) return;
    try {
      active.source.stop();
      active.source.disconnect();
      active.gain.disconnect();
    } catch (_) {}
    voices.delete(voice);
  }

  function stopVoice(voice) {
    if (!picoProfile) return stopRawVoice(voice);
    if (picoEffect?.voice !== voice) return;
    picoEffect = null;
    stopRawVoice(0);
    window.setTimeout(resumePicoMusic, 0);
  }

  function startVoice(voice, source, gain, durationMs) {
    // Internal replacement must always stop the former oscillator. The public
    // Pico `audio.stop(voice)` has different ownership semantics.
    stopRawVoice(voice);
    const active = { source, gain };
    voices.set(voice, active);
    source.onended = () => {
      if (voices.get(voice) === active) voices.delete(voice);
    };
    source.start();
    if (durationMs > 0) {
      window.setTimeout(() => {
        if (voices.get(voice) === active) stopVoice(voice);
      }, durationMs);
    }
  }

  function playTone(voice, frequencyHz, volume, durationMs) {
    if (sfxKey !== null) return;
    if (picoProfile) return playPicoTone(voice, frequencyHz, volume, durationMs);
    const audio = getContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = Math.max(20, Math.min(frequencyHz, audio.sampleRate / 2));
    gain.gain.value = Math.max(0, Math.min(volume, 1));
    oscillator.connect(gain);
    gain.connect(masterGain);
    startVoice(voice, oscillator, gain, durationMs);
  }

  function playNoise(voice, volume, durationMs) {
    if (sfxKey !== null) return;
    if (picoProfile) return playPicoNoise(voice, volume, durationMs);
    const audio = getContext();
    const length = Math.max(1, Math.ceil(audio.sampleRate * Math.max(durationMs, 1) / 1000));
    const buffer = audio.createBuffer(1, length, audio.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      const decay = 1 - index / samples.length;
      samples[index] = (Math.random() * 2 - 1) * decay;
    }
    const source = audio.createBufferSource();
    const gain = audio.createGain();
    source.buffer = buffer;
    gain.gain.value = Math.max(0, Math.min(volume, 1));
    source.connect(gain);
    gain.connect(masterGain);
    startVoice(voice, source, gain, durationMs);
  }

  function startPicoEffect(voice, source, gain, durationMs, priority) {
    if (picoEffect && picoEffect.priority > priority) return;
    const effect = { voice, priority };
    picoEffect = effect;
    picoMusicVoice = null;
    // The physical Pico has one output, stored as browser voice 0.  Do not
    // give `startVoice` the Lua voice number's timeout: an effect requested
    // on voice 1 or 2 otherwise asks stopVoice(0) to stop voice 1/2 and the
    // oscillator survives until the next effect.
    startVoice(0, source, gain, 0);
    window.setTimeout(() => {
      if (picoEffect !== effect) return;
      picoEffect = null;
      stopRawVoice(0);
      resumePicoMusic();
    }, Math.max(1, durationMs));
  }

  function resumePicoMusic() {
    if (!picoMusic || picoEffect || sfxKey !== null) return;
    const { frequencyHz, volume } = picoMusic;
    const audio = getContext();
    if (picoMusicVoice) {
      picoMusicVoice.source.frequency.setValueAtTime(
        Math.max(40, Math.min(frequencyHz, audio.sampleRate / 2)),
        audio.currentTime,
      );
      picoMusicVoice.gain.gain.setValueAtTime(volume, audio.currentTime);
      return;
    }
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = Math.max(40, Math.min(frequencyHz, audio.sampleRate / 2));
    gain.gain.value = volume;
    oscillator.connect(gain);
    gain.connect(masterGain);
    startVoice(0, oscillator, gain, 0);
    picoMusicVoice = { source: oscillator, gain };
  }

  function playPicoTone(voice, frequencyHz, volume, durationMs) {
    const audio = getContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = Math.max(20, Math.min(frequencyHz, audio.sampleRate / 2));
    gain.gain.value = Math.max(0, Math.min(volume, 1));
    oscillator.connect(gain);
    gain.connect(masterGain);
    startPicoEffect(voice, oscillator, gain, durationMs || 2000, 2);
  }

  function playPicoNoise(voice, volume, durationMs) {
    const audio = getContext();
    const length = Math.max(1, Math.ceil(audio.sampleRate * Math.max(durationMs, 1) / 1000));
    const buffer = audio.createBuffer(1, length, audio.sampleRate);
    const samples = buffer.getChannelData(0);
    // The Pico changes its PWM frequency at 1 kHz. Generate that same family
    // of randomly retuned square waves rather than browser white noise.
    let state = 0xace1;
    let frequency = 110;
    let phase = 0;
    for (let index = 0; index < samples.length; index += 1) {
      if (index % Math.max(1, Math.floor(audio.sampleRate / 1000)) === 0) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        frequency = 180 + state % 5800;
      }
      phase += frequency / audio.sampleRate;
      if (phase >= 1) phase -= 1;
      samples[index] = phase < 0.5 ? 0.8 : -0.8;
    }
    const source = audio.createBufferSource();
    const gain = audio.createGain();
    source.buffer = buffer;
    gain.gain.value = Math.max(0, Math.min(volume, 1));
    source.connect(gain);
    gain.connect(masterGain);
    startPicoEffect(voice, source, gain, durationMs, 3);
  }

  function playMusicTone(frequencyHz, volume, durationMs) {
    if (frequencyHz <= 0 || volume <= 0) { picoMusic = null; picoMusicVoice = null; if (!picoEffect && sfxKey === null) stopRawVoice(0); return; }
    if (!picoProfile) return playTone(0, frequencyHz, volume, durationMs);
    picoMusic = {
      frequencyHz,
      volume: Math.max(0, Math.min(volume, 1)),
      durationMs: Math.max(1, durationMs),
    };
    resumePicoMusic();
  }

  function stopMusic() {
    if (!picoProfile) {
      for (let voice = 0; voice < 3; voice += 1) stopVoice(voice);
      return;
    }
    picoMusic = null;
    picoMusicVoice = null;
    if (!picoEffect && sfxKey === null) {
      stopRawVoice(0);
    }
  }

  function unlockAudio() {
    getContext();
  }

  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "chibicode-audio-settings") setMasterVolume(data.volume);
    if (data.type === "chibicode-audio-request-settings") {
      event.source?.postMessage({ type: "chibicode-audio-settings", volume: masterVolume }, "*");
    }
  });

  ["pointerdown", "keydown", "touchstart"].forEach((event) => {
    window.addEventListener(event, unlockAudio, { capture: true, passive: true });
  });

  const channelKeys = new Map();
  const channelLevels = new Map();
  function updateChannelGains() {
    const gains = ChibiSfx.mixGains([0, 1, 2, 3].map(voice => channelLevels.get(voice)));
    for (const [voice, active] of voices) {
      if (active.mixGain === gains[voice]) continue;
      const param = active.gain.gain;
      if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(gains[voice], context.currentTime, gains[voice] < (active.mixGain ?? 1) ? .0003 : .05);
      else param.value = gains[voice];
      active.mixGain = gains[voice];
    }
  }
  function channelStop(voice) {
    channelKeys.delete(voice); channelLevels.delete(voice); stopRawVoice(voice); updateChannelGains();
  }
  function channelStep(voice, hz, volume, waveform, durationMs, foreground = 0, musicTone = 0, outputGain = 256) {
    if (!Number.isInteger(voice) || voice < 0 || voice >= 4) return;
    if (!volume || (!hz && waveform !== 1)) return channelStop(voice);
    channelLevels.set(voice, { volume, waveform, foreground: !!foreground, musicTone: !!musicTone, gain: outputGain });
    const key = `${hz}/${volume}/${waveform}/${musicTone}`;
    if (channelKeys.get(voice) === key) { updateChannelGains(); return; }
    channelKeys.set(voice, key);
    const audio = getContext();
    const source = ChibiSfx.createSource(audio, hz, volume, waveform === 1, Math.max(2000, durationMs), waveform, !!musicTone);
    source.loop = true;
    const gain = audio.createGain();
    // A fresh GainNode defaults to 1. Set the full bus/Lua gain before starting
    // the note: ramping down afterwards leaks a loud attack, even when muted.
    const mixGain = ChibiSfx.mixGains([0, 1, 2, 3].map(channel => channelLevels.get(channel)))[voice];
    gain.gain.value = mixGain;
    connectSfx(source, gain, audio);
    startVoice(voice, source, gain, 0);
    voices.get(voice).mixGain = mixGain;
    updateChannelGains();
  }
  function register(imports) {
    imports.env.chibicode_voice_step = channelStep;
    imports.env.chibicode_voice_stop = channelStop;
    imports.env.chibicode_sfx_step = sfxStep;
    imports.env.chibicode_sfx_end = sfxEnd;
    imports.env.chibicode_play_tone = playTone;
    imports.env.chibicode_play_noise = playNoise;
    imports.env.chibicode_play_music_tone = playMusicTone;
    imports.env.chibicode_stop_music = stopMusic;
    imports.env.chibicode_stop_voice = stopVoice;
  }

  miniquad_add_plugin({ name: "chibicode_audio", version: 1, register_plugin: register });
  window.parent?.postMessage({ type: "chibicode-audio-request-settings" }, "*");
})();
