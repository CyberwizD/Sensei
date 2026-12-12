# Sensei — MVP

A Chrome side-panel reading companion that **explains first and reads verbatim
only when asked**.

Sensei sits beside notes, slides, PDFs, and articles on a PC. You can ask about
what you are looking at, interrupt it mid-sentence, and keep moving without
manually uploading files or switching apps. Extracted text and optional frames
are sent to Sensei's managed backend for each question, after a first-use
context preview and consent step.

This repository contains the complete Manifest V3 extension plus a Go backend
with both a local mock and an optional real streaming text-and-vision provider.
The shared contract lives in [`docs/BACKEND.md`](docs/BACKEND.md).

---

## What works in this MVP

- **Side panel companion** with explicit `Idle / Listening / Thinking /
  Speaking / Interrupted` states.
- **Voice + typed questions** using Chrome's Web Speech APIs. Typed input is
  always available as a fallback.
- **Streaming answers**: SSE deltas are appended to the transcript and spoken
  sentence-by-sentence as they arrive.
- **Barge-in**:
  - say “wait” / start a new question while Sensei is speaking (experimental,
    uses an echo guard),
  - or use the always-reliable **Stop** button, `Esc`, or `Alt+Shift+X`.
  Interrupting cancels the HTTP request, stops audio immediately, and starts
  listening.
- **Context capture**:
  - selection (highest priority),
  - paragraph/block under the selection or nearest the viewport center,
  - visible viewport text,
  - main page text,
  - automatic JPEG snapshot when a page has no readable text (PDFs, scans,
    slide viewers),
  - manual **Snapshot**,
  - **Region** capture for one diagram, equation, paragraph, or part of a slide,
  - **Watch window** via `getDisplayMedia` for PowerPoint, Word, an external PDF
    viewer, or another app — a fresh frame is attached to each question.
- **Context transparency**: the first question shows exactly which text/frame
  will be sent, and the context chip can reopen that preview at any time.
- **Short session memory**: last 8 turns / ~6.2k chars, bounded and persisted
  only in `chrome.storage.session` for the current browser session.
- **Cost-aware client**: hard context caps, bounded history, images only on
  demand, no keys in the extension.
- **Graceful failures**: denied mic, unsupported speech APIs, ended window
  shares, restricted pages, backend down, rate limits, empty responses.
- **Settings**: voice, speed, language, voice barge-in, automatic context,
  automatic snapshots, test connection, and new session. Backend overrides are
  available under Advanced developer settings.
- **Shortcuts**: toolbar opens the panel; `Alt+Shift+S` listen, `Alt+Shift+X`
  interrupt.

No build step, no dependencies, no bundler. The extension is plain ES modules.

---

## Quick start

### 1. Run the development backend

```bash
cd backend
GOWORK=off go run .
# Sensei dev backend listening on http://127.0.0.1:8787
```

`GOWORK=off` avoids a parent `go.work` that points at unrelated modules. The
stub returns canned answers but streams exactly like the real thing.

For free-tier prototype explanations, configure `SENSEI_PROVIDER=openrouter`
and `OPENROUTER_API_KEY`. OpenAI is also supported. See
[`backend/README.md`](backend/README.md); provider keys remain server-side.

### 2. Load the extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. **Load unpacked** → select the `extension/` directory.
4. Pin Sensei to the toolbar if you like.
5. Click the Sensei icon to open the side panel. (Chrome 116+.)

### 3. Try it

1. Open an article, Google Doc, PDF, or slide deck.
2. Open the side panel. The packaged extension uses the managed backend and
   creates a device session automatically; there is no URL, token, or code to
   enter. Developers can override the backend under **Advanced settings**.
3. Select a paragraph on the page.
4. Click the mic (or hold `Space`) and say: **“Explain this section.”**
5. While Sensei is speaking, say **“wait”**, press `Esc`, or click **Stop**.
   Speech stops immediately and it starts listening.
6. Ask: **“Read that paragraph out loud, word for word.”**
7. For an external PDF/Word/PowerPoint window, click **Watch window**, pick the
   window, then ask a question. A fresh frame is captured for that turn.

No microphone? Type in the composer and press Enter. Typed turns still stream,
speak, and accept an interrupt.

---

## Controls

| Control | What it does |
| --- | --- |
| Mic button | Click to listen; click again (or pause ~1.3 s) to send. Hold `Space` for push-to-talk. |
| `Space` (hold) | Talk. Pressing it while Sensei speaks interrupts immediately. |
| `Esc` | Interrupt playback and listen. If already listening, discard. |
| `Stop` | Stop playback/request and listen; while listening, discard. |
| `Alt+Shift+S` | Toggle listening from anywhere in Chrome. |
| `Alt+Shift+X` | Interrupt Sensei. |
| `Watch window` | Share an external window; each question captures a fresh frame. |
| `Snapshot` | Attach the current tab or shared-window frame to the next question. |
| `Region` | Drag over part of the current tab/shared window and attach only that crop. |
| Settings gear | Voice, rate, language, barge-in, and context behavior; developer backend overrides are under Advanced. |
| Context chip | Preview the text and optional frame Sensei would send with a question. |
| New session (↻) | Clear transcript and short-term memory. |

Customize Chrome shortcuts at `chrome://extensions/shortcuts`.

---

## How context is chosen

For every turn the extension assembles a bounded request:

1. **Shared window** if `Watch window` is on → fresh JPEG frame, no page text.
2. Otherwise, if **Use active page text** is enabled:
   - `selection` (what you highlighted),
   - `focusedText` (the selected block or paragraph nearest the viewport center),
   - `visibleText` (what is on screen),
   - `pageText` (main readable content, bounded to 10k chars).
3. If the page has almost no readable text and **Snapshot pages without
   readable text** is on → a JPEG of the visible tab is attached automatically.
4. A manual **Snapshot** or **Region** overrides the automatic frame for the
   next question.

The backend receives selection, visible text, page text, headings, and an
optional image. It should prioritize selection → visible → page → image. The
full schema and prompt guidance are in [`docs/BACKEND.md`](docs/BACKEND.md).

Nothing is persisted server-side by this MVP. The transcript and session id
live in `chrome.storage.session`; page text and frames are never written to
extension storage.

---

## Repository layout

```
Sensei/
├── extension/                    # Load unpacked into Chrome
│   ├── manifest.json             # MV3, sidePanel, commands, content script
│   ├── background/
│   │   └── service-worker.js     # panel open, shortcuts, tab capture, routing
│   ├── content/
│   │   └── reader-context.js     # selection / viewport / page text extraction
│   ├── sidepanel/
│   │   ├── index.html
│   │   ├── styles.css
│   │   └── js/
│   │       ├── app.js            # controller + UI state machine
│   │       ├── api.js            # SSE client + backend errors
│   │       ├── config.js         # settings + limits
│   │       ├── context.js        # tab/text/snapshot helpers
│   │       ├── media.js          # getDisplayMedia capture
│   │       ├── speech.js         # STT/TTS adapters, sentence chunking, echo guard
│   │       └── store.js          # bounded session memory
│   └── icons/
├── backend/                      # Development stub in Go (no AI)
│   ├── main.go
│   ├── go.mod
│   └── README.md
├── docs/
│   └── BACKEND.md                # Streaming contract + prompt + guardrails
├── tests/                        # Node tests for pure client pieces
├── Makefile
└── README.md
```

---

## MVP validation plan

Give this to 5–10 PC-based testers working through real notes/slides/PDFs. Watch
for **return use**, not just first-session enthusiasm.

Signals to log/observe:

- Do testers come back on another day without being asked?
- Do they ask follow-ups or interrupt, rather than listening to one long answer?
- Do they use Watch window for PDFs/PowerPoint, or does tab capture cover it?
- Which turns fail: no context, wrong context, mic, backend latency, TTS voice?
- Does automatic page snapshots feel helpful or creepy/noisy?
- Median time from releasing the mic to first spoken word.

Short script for testers:

1. Open your actual lecture notes or a slide PDF.
2. Ask Sensei to explain a section you already find confusing.
3. Cut it off mid-sentence when it says something unclear and ask a follow-up.
4. Ask it to read one paragraph word for word.
5. Try one external PDF or PowerPoint window with Watch window.
6. Next day, use it again on a new reading task without prompting.

Useful instrumentation for the real backend: per-turn latency, provider tokens,
interrupt rate, context source, mic/STT failure codes, and session count per
tester. Do not log document content.

---

## Known limitations / gotchas

- **Chrome side panel only.** Chrome 116+; the layout is designed for a narrow
  panel. Other Chromium browsers may lag on side-panel and Web Speech APIs.
- **Chrome Web Speech is cloud-backed.** Recognition may send audio to Google
  and needs a network connection. TTS voices vary by OS; a good cloud TTS is a
  likely upgrade. The adapters in `speech.js` are the swap points.
- **Brave voice input needs its on-device model.** Brave exposes
  `SpeechRecognition` but has no working cloud transcription service, so the
  mic fails with a misleading `network` error (your internet is fine). Enable
  `brave://flags/#brave-on-device-speech-recognition` (Enabled → Relaunch),
  then turn on “On-device speech recognition” in Settings → Privacy and
  security and download the English model (~700 MB) — Sensei also offers that
  download from the mic button when Brave reports the model as downloadable —
  or use Chrome/Chromium for voice. Chromium's cloud recognizer works, but
  audio then goes to Google.
- **Echo / voice barge-in.** While Sensei speaks, the mic listens for an
  interruption. Headphones are recommended. The echo guard ignores transcripts
  that match recent speech, and the Stop button/`Esc`/`Alt+Shift+X` always work.
  If voice barge-in is noisy, turn it off in Settings.
- **PDFs and slide viewers** often have no DOM text. The extension falls back to
  a visible-tab snapshot; use Watch window for external viewers.
- **`file://` pages** require “Allow access to file URLs” in the extension's
  details page. Without it, use Snapshot.
- **Restricted pages** (`chrome://`, the Chrome Web Store, some auth/extension
  pages) cannot be scripted or captured. Sensei will say there is no text.
- **`getDisplayMedia` from the side panel** uses Chrome's window picker. If the
  browser/build blocks it, Snapshot of the current tab still works. Sharing
  indicators remain visible while Watch window is on.
- **Shortcut conflicts** can prevent `Alt+Shift+S/X` from registering; set them
  at `chrome://extensions/shortcuts`.
- **TTS autoplay quirks.** If playback is silent, click once in the panel (user
  gesture), check the selected voice, and check the OS output device.
- **Linux/Brave speech engine.** Chromium-based browsers on Linux use the
  system Speech Dispatcher service. On Omarchy, install it with
  `omarchy pkg add speech-dispatcher espeak-ng`, then fully restart the browser.
  Sensei retries a failed selected voice with another available/system voice,
  but it cannot synthesize audio when the operating system exposes no engine.
- **Service worker is ephemeral.** Audio, recognition, and display capture live
  in the side panel document, not the worker. Closing the panel stops a session.
- **The mock provider is not an LLM.** Its replies are templates. The “mock
  backend” notice is intentional; configure the real provider for model answers.

---

## Security and privacy

- **Zero provider secrets in `extension/`.** All model calls go through the
  backend. The managed backend automatically issues a signed, per-installation
  session token and stores it in `chrome.storage.local`; it is not a provider
  API key or a user identity.
- **Ephemeral capture.** Page text and JPEG frames are held in memory for the
  active request. They are not written to extension storage or logged by the
  backend. Real-provider requests set `store: false`; review the provider's
  separate abuse-monitoring and retention policy. The current free Nemotron
  prototype requires OpenRouter's data-collection-enabled routing, which is
  disclosed in the first-use context review. Do not use confidential material.
  A paid release should use an eligible zero-data-retention route.
- **Bounded context.** 4k selection / 3k focused passage / 4.5k visible / 10k
  page / last 8 turns, plus a 1,440px-wide JPEG only when needed.
- **Host permissions.** `<all_urls>` is used to read arbitrary reading pages and
  capture the visible tab. This is a broad permission and will be scrutinized in
  a store review; a production release should move toward `activeTab` + optional
  host permissions where feasible.
- **Mic disclosure.** Chrome may show a mic indicator during listening and
  barge-in. No audio is sent to your backend. In Chrome/Chromium, speech
  recognition is handled by Google's cloud service; in Brave 1.100+ with the
  model downloaded, it is processed on-device. Disclose this to testers.
- **No billing/subscription system** in this MVP. The backend has output, rate,
  and in-memory daily caps; add persistent budgets and alerts before sharing widely.

---

## Tests

Pure client logic plus real-HTTP cancellation and state-transition coverage has
Node tests:

```bash
make test
# or: node --test tests/*.test.mjs
```

Backend build/vet:

```bash
cd backend && GOWORK=off go vet ./... && GOWORK=off go build ./...
```

Manual browser/device testing uses the scenario matrix in
[`docs/SCENARIO_MATRIX.md`](docs/SCENARIO_MATRIX.md).
Real-model responses use the rubric in
[`docs/ANSWER_QUALITY.md`](docs/ANSWER_QUALITY.md).

---

## Next steps

1. Add persistent per-user budgets and replace anonymous device sessions with
   revocable account authentication before charging users or sharing broadly.
2. Add a barge-in path that does not depend on Chrome's recognition echo
   behavior (WebAudio VAD or a streaming STT websocket).
3. Improve PDF text extraction and built-in viewer handling.
4. Add latency and failure telemetry that never includes content.
5. Only after retention is proven: onboarding, voice selection presets, cloud
   TTS/STT, and packaging beyond Load unpacked.
