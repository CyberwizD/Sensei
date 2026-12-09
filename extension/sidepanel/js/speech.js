/**
 * Voice adapters.
 *
 * SpeechInput and SpeechOutput wrap the browser Web Speech APIs behind small
 * interfaces so cloud STT/TTS can replace them later without touching the app
 * controller. Nothing here talks to the network directly beyond what Chrome's
 * own speech services do.
 */

const SpeechRecognitionConstructor = () =>
  globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;

const ABBREVIATION = /\b(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|fig|eq|no|approx|dept|est|al)\.$/i;

const ECHO_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "than", "that", "this",
  "these", "those", "is", "are", "was", "were", "be", "been", "being", "to",
  "of", "in", "on", "at", "for", "with", "about", "as", "by", "from", "it",
  "its", "you", "your", "i", "we", "they", "he", "she", "them", "his", "her",
  "so", "just", "like", "can", "could", "would", "should", "will", "do",
  "does", "did", "have", "has", "had", "not", "what", "which", "when", "where",
  "how", "why", "there", "here", "up", "out", "into", "over", "more", "most",
  "also", "very", "really", "okay", "ok", "well", "now", "one", "some", "any",
]);

export function wordTokens(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .split(/[^a-z0-9\u00c0-\u024f]+/i)
    .filter(Boolean);
}

export function isInterruptOnly(text) {
  const normalized = String(text || "").trim().replace(/[.!?,;:]+$/g, "");
  return /^(wait|stop|hold on|hang on|pause|no|not now)$/i.test(normalized);
}

/**
 * Recognizers sometimes transcribe Sensei's own speaker output. This is a
 * cheap echo guard based on content-word overlap with recently spoken text.
 * The Stop button / shortcut never relies on it, so it is allowed to be
 * conservative: a false positive only costs one ignored voice interruption.
 */
export function looksLikeEcho(heard, spoken) {
  const heardWords = wordTokens(heard);
  if (heardWords.length < 2) return false;

  const spokenWords = new Set(wordTokens(spoken));
  if (spokenWords.size === 0) return false;

  const heardFlat = heardWords.join(" ");
  const spokenFlat = wordTokens(spoken).join(" ");
  if (heardFlat.length >= 10 && spokenFlat.includes(heardFlat)) return true;

  const contentWords = heardWords.filter(
    (word) => word.length > 2 && !ECHO_STOPWORDS.has(word),
  );
  if (contentWords.length < 4) return false;

  let hits = 0;
  for (const word of contentWords) {
    if (spokenWords.has(word)) hits += 1;
  }

  return hits / contentWords.length >= 0.8;
}

export function sanitizeForSpeech(text) {
  let value = String(text || "");
  if (!value) return "";

  value = value.replace(/```[\s\S]*?```/g, " ");
  value = value.replace(/`([^`]*)`/g, "$1");
  value = value.replace(/\[([^\]]+)\]\((?:[^)]*)\)/g, "$1");
  value = value.replace(/https?:\/\/\S+/g, " ");
  value = value.replace(/^#{1,6}\s+/gm, "");
  value = value.replace(/(\*\*|__)(.*?)\1/g, "$2");
  value = value.replace(/(?<![\w*])[*_]([^*_\n]+)[*_](?![\w*])/g, "$1");
  value = value.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "");
  value = value.replace(/^\s*>\s?/gm, "");
  value = value.replace(/\s+/g, " ").trim();

  return value;
}

/**
 * Split streamed text into speakable sentences without waiting for the whole
 * answer. Returns complete sentences plus the trailing unfinished fragment.
 */
export function takeSentences(input) {
  const buffer = String(input || "");
  const sentences = [];
  let start = 0;

  for (let index = 0; index < buffer.length; index += 1) {
    const char = buffer[index];
    const isBoundary =
      char === "\n" ||
      char === "!" ||
      char === "?" ||
      char === "…" ||
      char === ".";

    if (!isBoundary) continue;

    const next = buffer[index + 1];
    if (next === undefined) break; // wait for the rest of the stream
    if (!/\s/.test(next) && char !== "\n") continue;
    if (char === "." && ABBREVIATION.test(buffer.slice(Math.max(0, index - 8), index + 1))) {
      continue;
    }

    const sentence = buffer.slice(start, index + 1).trim();
    if (sentence) sentences.push(sentence);
    start = index + 1;
  }

  let rest = buffer.slice(start);

  // A wall of text with no punctuation should still start speaking promptly.
  if (rest.length > 320) {
    const splitAt = rest.lastIndexOf(" ", 250);
    if (splitAt > 40) {
      sentences.push(rest.slice(0, splitAt).trim());
      rest = rest.slice(splitAt + 1);
    } else {
      sentences.push(rest.slice(0, 280).trim());
      rest = rest.slice(280);
    }
  }

  return { sentences: sentences.filter(Boolean), rest };
}

export class SpeechOutput {
  constructor({ onStart, onEnd, onError, onVoicesChanged } = {}) {
    this.synth =
      typeof window !== "undefined" && "speechSynthesis" in window
        ? window.speechSynthesis
        : null;
    this.voices = [];
    this.rate = 1.05;
    this.voiceURI = "";
    this.queue = [];
    this.buffer = "";
    this.active = false;
    this.started = false;
    this.cancelled = false;
    this.completed = true;
    this.recentText = "";

    this.onStart = onStart;
    this.onEnd = onEnd;
    this.onError = onError;
    this.onVoicesChanged = onVoicesChanged;

    if (this.synth) {
      this.refreshVoices();
      this.synth.onvoiceschanged = () => {
        this.refreshVoices();
        this.onVoicesChanged?.(this.getVoices());
      };
      // Chrome occasionally pauses long speech synthesis; nudge it back.
      this.watchdog = setInterval(() => {
        if (this.active && this.synth.paused) {
          try {
            this.synth.resume();
          } catch {
            /* ignore */
          }
        }
      }, 8000);
    }
  }

  get supported() {
    return Boolean(this.synth);
  }

  get speaking() {
    return Boolean(
      this.synth &&
        (this.active || this.queue.length > 0 || this.buffer.trim().length > 0),
    );
  }

  refreshVoices() {
    if (!this.synth) return;
    try {
      this.voices = this.synth.getVoices() || [];
    } catch {
      this.voices = [];
    }
  }

  getVoices() {
    if (this.synth && this.voices.length === 0) this.refreshVoices();
    const voices = [...this.voices];
    const preferred = (voice) =>
      /natural|neural/i.test(voice.name)
        ? 0
        : /google/i.test(voice.name)
          ? 1
          : /samantha|aria|jenny|zira|daniel|alex/i.test(voice.name)
            ? 2
            : 3;
    voices.sort((a, b) => {
      const aEnglish = /^en(-|_)/i.test(a.lang || "") ? 0 : 1;
      const bEnglish = /^en(-|_)/i.test(b.lang || "") ? 0 : 1;
      if (aEnglish !== bEnglish) return aEnglish - bEnglish;
      const diff = preferred(a) - preferred(b);
      if (diff !== 0) return diff;
      return String(a.name).localeCompare(String(b.name));
    });
    return voices.map((voice) => ({
      voiceURI: voice.voiceURI,
      name: voice.name,
      lang: voice.lang,
      localService: voice.localService,
    }));
  }

  setOptions({ rate, voiceURI } = {}) {
    if (Number.isFinite(Number(rate))) {
      this.rate = Math.min(1.6, Math.max(0.7, Number(rate)));
    }
    if (typeof voiceURI === "string") this.voiceURI = voiceURI;
  }

  begin() {
    this.cancelled = false;
    this.completed = false;
    this.queue = [];
    this.buffer = "";
    this.active = false;
    this.started = false;
    this.recentText = "";
    if (this.synth) {
      try {
        this.synth.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  enqueue(delta) {
    if (!this.synth || this.cancelled) return;
    const cleaned = sanitizeForSpeech(delta);
    if (!cleaned) return;

    const separator = this.buffer && !this.buffer.endsWith(" ") ? " " : "";
    this.buffer += separator + cleaned;

    const { sentences, rest } = takeSentences(this.buffer);
    this.buffer = rest;
    for (const sentence of sentences) this.pushSentence(sentence);
  }

  flush() {
    if (!this.synth || this.cancelled) return;
    const remainder = sanitizeForSpeech(this.buffer);
    this.buffer = "";
    if (remainder) this.pushSentence(remainder);
  }

  pushSentence(sentence) {
    const value = String(sentence || "").trim();
    if (!value) return;
    this.completed = false;
    this.queue.push(value);
    this.recentText = `${this.recentText} ${value}`.slice(-1800);
    if (!this.active) this.speakNext();
  }

  speakNext() {
    if (!this.synth || this.cancelled) return;

    if (this.queue.length === 0) {
      this.active = false;
      if (!this.completed) {
        this.completed = true;
        this.onEnd?.({ reason: "complete" });
      }
      return;
    }

    this.active = true;
    const text = this.queue.shift();
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = this.pickVoice();
    if (voice) {
      // A stale voice object (or an injected/mock synthesiser) can make this
      // assignment throw. Speaking with the default voice is better than
      // dropping the whole answer.
      try {
        utterance.voice = voice;
      } catch {
        /* fall back to the default voice */
      }
    }
    utterance.lang = voice?.lang || "en-US";
    utterance.rate = this.rate;
    utterance.pitch = 1;
    utterance.volume = 1;

    utterance.onstart = () => {
      if (this.cancelled) return;
      if (!this.started) {
        this.started = true;
        this.onStart?.();
      }
    };

    utterance.onend = () => {
      if (this.cancelled) return;
      this.speakNext();
    };

    utterance.onerror = (event) => {
      const code = event?.error || "speech-error";
      if (code === "interrupted" || code === "canceled") return;
      this.onError?.(code);
      if (!this.cancelled) this.speakNext();
    };

    try {
      this.synth.speak(utterance);
    } catch (error) {
      this.onError?.(error instanceof Error ? error.message : String(error));
      this.active = false;
      this.speakNext();
    }
  }

  pickVoice() {
    if (!this.synth) return null;
    if (this.voices.length === 0) this.refreshVoices();

    if (this.voiceURI) {
      const selected = this.voices.find((voice) => voice.voiceURI === this.voiceURI);
      if (selected) return selected;
    }

    const english = this.voices.filter((voice) => /^en(-|_)/i.test(voice.lang || ""));
    if (english.length > 0) {
      return (
        english.find((voice) => /natural|neural/i.test(voice.name)) ||
        english.find((voice) => /google/i.test(voice.name)) ||
        english.find((voice) => /samantha|aria|jenny|zira|daniel|alex/i.test(voice.name)) ||
        english[0]
      );
    }

    return this.voices[0] || null;
  }

  cancel() {
    this.cancelled = true;
    this.completed = true;
    this.queue = [];
    this.buffer = "";
    this.active = false;
    this.started = false;
    this.recentText = "";
    if (this.synth) {
      try {
        this.synth.cancel();
      } catch {
        /* ignore */
      }
    }
  }
}

export class SpeechInput {
  constructor({
    lang = "en-US",
    onInterim,
    onFinal,
    onStart,
    onEnd,
    onError,
  } = {}) {
    this.lang = lang;
    this.onInterim = onInterim;
    this.onFinal = onFinal;
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.onError = onError;

    this.recognition = null;
    this.active = false;
    this.mode = "query";
    this.finalText = "";
    this.interimText = "";
    this.keepAlive = false;
    this.aborted = false;
    this.generation = 0;
  }

  get supported() {
    return Boolean(SpeechRecognitionConstructor());
  }

  start({ mode = "query" } = {}) {
    this.mode = mode;
    this.keepAlive = mode === "barge";

    if (this.active) return true;
    if (!this.supported) {
      this.onError?.("unsupported");
      return false;
    }

    this._startRecognition();
    return true;
  }

  _startRecognition() {
    const Constructor = SpeechRecognitionConstructor();
    if (!Constructor) return;

    const generation = ++this.generation;
    this.aborted = false;
    this.active = true;

    const recognition = new Constructor();
    this.recognition = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = this.lang;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      if (generation !== this.generation) return;
      this.onStart?.({ mode: this.mode });
    };

    recognition.onresult = (event) => {
      if (generation !== this.generation) return;

      let interim = "";
      let finalDelta = "";

      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const transcript = result[0]?.transcript || "";
        if (result.isFinal) {
          finalDelta += transcript;
          this.finalText = `${this.finalText} ${transcript}`.trim().slice(-4000);
        } else {
          interim += transcript;
        }
      }

      this.interimText = interim.trim();

      if (interim.trim()) {
        this.onInterim?.(interim.trim(), this.finalText, this.mode);
      }
      if (finalDelta.trim()) {
        this.onFinal?.(finalDelta.trim(), this.finalText, this.mode);
      }
    };

    recognition.onerror = (event) => {
      if (generation !== this.generation) return;
      const code = event?.error || "unknown";
      if (code === "no-speech" || code === "aborted") return;
      if (code === "not-allowed" || code === "service-not-allowed") {
        this.keepAlive = false;
        this.aborted = true;
      }
      this.onError?.(code, event?.message);
    };

    recognition.onend = () => {
      if (generation !== this.generation) return;
      this.active = false;
      this.recognition = null;
      const endedMode = this.mode;
      this.onEnd?.(endedMode, this.finalText);

      if (this.keepAlive && !this.aborted && this.mode === "barge") {
        setTimeout(() => {
          if (
            generation === this.generation &&
            this.keepAlive &&
            this.mode === "barge" &&
            !this.active
          ) {
            this._startRecognition();
          }
        }, 320);
      }
    };

    try {
      recognition.start();
    } catch (error) {
      this.active = false;
      this.recognition = null;
      this.onError?.("start-failed", error instanceof Error ? error.message : String(error));
    }
  }

  setMode(mode) {
    this.mode = mode;
    this.keepAlive = mode === "barge";
  }

  stop() {
    this.keepAlive = false;
    this.aborted = true;
    this.generation += 1;
    const recognition = this.recognition;
    this.recognition = null;
    this.active = false;
    if (recognition) {
      try {
        recognition.stop();
      } catch {
        /* ignore */
      }
    }
  }

  abort() {
    this.keepAlive = false;
    this.aborted = true;
    this.generation += 1;
    const recognition = this.recognition;
    this.recognition = null;
    this.active = false;
    if (recognition) {
      try {
        recognition.abort();
      } catch {
        /* ignore */
      }
    }
  }

  resetTranscript() {
    this.finalText = "";
    this.interimText = "";
  }

  seedTranscript(text) {
    this.finalText = String(text || "");
    this.interimText = "";
  }

  setLang(lang) {
    this.lang = String(lang || "en-US");
    if (this.active) this.abort();
  }
}

export async function ensureMicrophoneAccess() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone access is not available in this browser.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  for (const track of stream.getTracks()) track.stop();
}

export function microphoneErrorMessage(error) {
  const name = error?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access was denied. Allow it for this extension in Chrome's site settings, then try again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Connect one and try again.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "The microphone is busy in another app. Close that app and try again.";
  }
  return error instanceof Error ? error.message : String(error || "Could not open the microphone.");
}

export function speechRecognitionErrorMessage(code) {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Chrome blocked speech recognition. Allow microphone access, then click the mic again. Typing still works.";
    case "audio-capture":
      return "No microphone input was available for speech recognition.";
    case "network":
      return "Chrome's speech recognition service could not be reached. Check your connection, or type your question.";
    case "language-not-supported":
      return "That recognition language is not supported by Chrome. Try English (US) in Settings.";
    case "unsupported":
      return "This browser does not support speech recognition. Use Chrome, or type your question below.";
    case "start-failed":
      return "Speech recognition could not start. Click the mic again, or type your question.";
    default:
      return `Speech recognition error: ${code}. You can type your question instead.`;
  }
}
