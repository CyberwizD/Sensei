import test from "node:test";
import assert from "node:assert/strict";

import {
  SpeechInput,
  SpeechOutput,
  isBraveNavigator,
  isChromiumNavigator,
  isInterruptOnly,
  looksLikeEcho,
  sanitizeForSpeech,
  sanitizeSpeechChunk,
  sanitizeVerbatimForSpeech,
  splitSpeechUnits,
  speechRecognitionNetworkMessage,
  takeSentences,
  wordTokens,
} from "../extension/sidepanel/js/speech.js";
import {
  MANAGED_BACKEND_URL,
  clampRate,
  isManagedBackendUrl,
  normalizeBackendUrl,
} from "../extension/sidepanel/js/config.js";

test("takeSentences keeps incomplete text for the next stream chunk", () => {
  const result = takeSentences("Hello world. This is still");
  assert.deepEqual(result.sentences, ["Hello world."]);
  assert.equal(result.rest.trim(), "This is still");
});

test("takeSentences waits when a sentence ends exactly at the buffer edge", () => {
  const result = takeSentences("Hello world.");
  assert.deepEqual(result.sentences, []);
  assert.equal(result.rest, "Hello world.");
});

test("takeSentences does not split abbreviations", () => {
  const result = takeSentences("Dr. Smith went home. The next part");
  assert.deepEqual(result.sentences, ["Dr. Smith went home."]);
  assert.equal(result.rest.trim(), "The next part");
});

test("takeSentences splits long unpunctuated runs", () => {
  const words = Array.from({ length: 120 }, (_, index) => `word${index}`);
  const result = takeSentences(words.join(" ") + " tail");
  assert.ok(result.sentences.length >= 1);
  assert.ok(result.sentences[0].length <= 260);
  assert.ok(result.rest.length > 0);
});

test("splitSpeechUnits keeps browser utterances short without losing words", () => {
  const input = Array.from({ length: 90 }, (_, index) => `word${index}`).join(" ");
  const units = splitSpeechUnits(input, 120);
  assert.ok(units.length > 1);
  assert.ok(units.every((unit) => unit.length <= 120));
  assert.equal(units.join(" "), input);
});

test("SpeechOutput retries a failed voice with the browser default", async () => {
  const previousWindow = globalThis.window;
  const previousUtterance = globalThis.SpeechSynthesisUtterance;
  const selectedVoice = {
    voiceURI: "broken-network-voice",
    name: "Network English",
    lang: "en-US",
    localService: false,
  };
  const calls = [];
  const errors = [];
  const spoken = [];
  let speaker;

  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.voice = null;
    }
  }

  const synth = {
    paused: false,
    cancel() {},
    resume() {},
    getVoices: () => [selectedVoice],
    speak(utterance) {
      calls.push(utterance);
      queueMicrotask(() => {
        if (calls.length === 1) utterance.onerror?.({ error: "synthesis-failed" });
        else {
          utterance.onstart?.();
          utterance.onend?.();
        }
      });
    },
  };

  try {
    globalThis.window = { speechSynthesis: synth };
    globalThis.SpeechSynthesisUtterance = MockUtterance;
    const completed = new Promise((resolve) => {
      speaker = new SpeechOutput({
        onEnd: resolve,
        onError: (code) => errors.push(code),
        onSentenceEnd: (text) => spoken.push(text),
      });
    });
    speaker.setOptions({ voiceURI: selectedVoice.voiceURI });
    speaker.begin();
    speaker.pushSentence("A short explanation.");
    await completed;

    assert.equal(calls.length, 2);
    assert.equal(calls[0].voice, selectedVoice);
    assert.equal(calls[1].voice, null);
    assert.deepEqual(errors, []);
    assert.deepEqual(spoken, ["A short explanation."]);
  } finally {
    if (speaker?.watchdog) clearInterval(speaker.watchdog);
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousUtterance === undefined) delete globalThis.SpeechSynthesisUtterance;
    else globalThis.SpeechSynthesisUtterance = previousUtterance;
  }
});

test("sanitizeForSpeech removes markdown noise and URLs", () => {
  const value = sanitizeForSpeech(
    "## Heading\n**Bold** and _italic_ [link](https://example.com) `code` https://example.org",
  );
  assert.equal(value, "Heading Bold and italic link code");
});

test("streamed speech chunks preserve provider word boundaries", () => {
  assert.equal(
    sanitizeSpeechChunk("The mito") + sanitizeSpeechChunk("chondria works. "),
    "The mitochondria works. ",
  );
  assert.equal(
    sanitizeSpeechChunk("Hello ") + sanitizeSpeechChunk("world."),
    "Hello world.",
  );
});

test("verbatim speech keeps source markers and URLs", () => {
  assert.equal(
    sanitizeVerbatimForSpeech("**Read** https://example.com\nexactly"),
    "**Read** https://example.com exactly",
  );
});

test("wordTokens normalizes punctuation, accents, and contractions", () => {
  assert.deepEqual(wordTokens("Don't stop — café!"), ["dont", "stop", "café"]);
});

test("isInterruptOnly recognizes short barge-in phrases", () => {
  for (const phrase of ["wait", "Wait!", "stop", "hold on", "no", "pause."]) {
    assert.equal(isInterruptOnly(phrase), true, phrase);
  }
  for (const phrase of ["wait why", "stop that step", "no that is wrong", "explain this"]) {
    assert.equal(isInterruptOnly(phrase), false, phrase);
  }
});

test("looksLikeEcho catches transcribed TTS output", () => {
  const spoken =
    "The mitochondrion is the site of aerobic respiration and produces ATP through the electron transport chain.";
  assert.equal(
    looksLikeEcho("the mitochondrion is the site of aerobic respiration", spoken),
    true,
  );
});

test("looksLikeEcho allows a genuine interruption", () => {
  const spoken =
    "The mitochondrion is the site of aerobic respiration and produces ATP through the electron transport chain.";
  assert.equal(looksLikeEcho("wait why does the second step happen", spoken), false);
  assert.equal(looksLikeEcho("what does ATP mean", spoken), false);
});

test("normalizeBackendUrl adds a scheme and trims trailing slashes", () => {
  assert.equal(normalizeBackendUrl("127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.equal(
    normalizeBackendUrl("https://api.example.com/sensei///"),
    "https://api.example.com/sensei",
  );
  assert.throws(() => normalizeBackendUrl(""));
  assert.throws(() => normalizeBackendUrl("ftp://example.com"));
});

test("Sensei recognizes only its managed production backend", () => {
  assert.equal(MANAGED_BACKEND_URL, "https://sensei-i7l0.onrender.com");
  assert.equal(isManagedBackendUrl("https://sensei-i7l0.onrender.com/"), true);
  assert.equal(isManagedBackendUrl("http://127.0.0.1:8787"), false);
});

test("clampRate bounds speaking speed", () => {
  assert.equal(clampRate(9), 1.6);
  assert.equal(clampRate(0.1), 0.7);
  assert.equal(clampRate("1.2"), 1.2);
  assert.equal(clampRate("nope"), 1.05);
});

test("Brave is detected from navigator.brave or user-agent brands", () => {
  const braveNav = {
    brave: {},
    userAgent: "Mozilla/5.0 HeadlessChrome/157.0.0.0 Safari/537.36",
    userAgentData: { brands: [{ brand: "Brave", version: "157" }, { brand: "Chromium", version: "157" }] },
  };
  const chromiumNav = {
    userAgent: "Mozilla/5.0 HeadlessChrome/155.0.0.0 Safari/537.36",
    userAgentData: { brands: [{ brand: "Chromium", version: "155" }] },
  };

  assert.equal(isBraveNavigator(braveNav), true);
  assert.equal(isBraveNavigator(chromiumNav), false);
  assert.equal(isChromiumNavigator(chromiumNav), true);
  assert.equal(isChromiumNavigator(braveNav), false);
});

test("the network error guidance names the Brave on-device model fix", () => {
  const braveNav = { brave: {}, userAgent: "Mozilla/5.0", userAgentData: { brands: [] } };
  const message = speechRecognitionNetworkMessage(braveNav);
  assert.match(message, /Brave/);
  assert.match(message, /On-device speech recognition/);
  assert.match(message, /mic and internet are probably fine/);
});

test("prepareLocalRecognition is a no-op outside Brave", async () => {
  const input = new SpeechInput({ lang: "en-US" });
  // No SpeechRecognition constructor exists in Node, so this must report
  // "unsupported" (or "not-brave" if a constructor is ever present) and must
  // never flip useLocal on.
  const result = await input.prepareLocalRecognition();
  assert.equal(result.ready, false);
  assert.equal(result.needsInstall, false);
  assert.equal(input.useLocal, false);
});
