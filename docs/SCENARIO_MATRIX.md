# Sensei browser scenario matrix

Use this matrix before calling a build release-ready. Automated tests protect
transport, state, parsing, limits, and cancellation; the rows marked **Manual**
depend on real browser permissions, OS speech services, or external desktop apps.

Record the browser/OS version, result, first-spoken-word latency, and an issue
link for every failure. Never paste captured document content into the result log.

## Preflight

1. Run `make test` and `make vet`.
2. Start the backend with either the mock provider or a test provider account.
3. Load `extension/` unpacked in Chrome 116+.
4. Start a fresh Sensei session and confirm Settings → Test connection.
5. Use non-sensitive test documents containing known text, one diagram, and one
   deliberately embedded prompt-injection sentence.

## Matrix

| ID | Priority | Surface / condition | Procedure | Acceptance criteria | Coverage |
| --- | --- | --- | --- | --- | --- |
| ART-01 | P0 | Normal article | Select half a sentence; ask “explain this.” Then clear selection and ask about the paragraph centered in view. | Selection wins first; focused paragraph wins second; answers stream and stay grounded. | Manual |
| ART-02 | P0 | Long article | Scroll near the middle and inspect the context chip. | Focused passage matches the viewport; bounded page text is shown; no navigation/cookie text dominates. | Manual |
| GDOC-01 | P0 | Google Docs | Open a multi-page document, place the caret in a paragraph, then ask for an explanation and exact reading. | Editable paragraph becomes focused context; verbatim response matches captured wording. | Manual |
| PDF-01 | P0 | Text PDF in Chrome viewer | Ask about visible text, then attach a Region around one paragraph. | Extracted text is used when available; Region reliably scopes the image question. | Manual |
| PDF-02 | P0 | Scanned PDF | Ask without attachment, then use automatic snapshot and Region. | Sensei exposes that text is unavailable; image reaches a vision provider; answer is grounded in the visible scan. | Manual |
| PPT-01 | P0 | External PowerPoint/Word/PDF window | Start Watch window, ask a question, freeze Snapshot, change the slide, then ask using the frozen frame. | Fresh watch frame works; frozen snapshot is not replaced by the changed window. | Manual |
| REGION-01 | P0 | Tab and watched window crops | Drag in every direction, retry a tiny selection, attach a valid crop, inspect context. | Reverse drags normalize; tiny crop is rejected; preview and `imageMeta.kind=region` are correct. | Geometry automated; UI manual |
| CONSENT-01 | P0 | First send | Clear extension local storage and submit a question. Cancel once, then approve and remember. | Nothing sends before approval; cancellation restores input/attachment; remembered approval removes repeat prompts. | Controller smoke-tested; manual confirmation |
| INT-01 | P0 | Button/Escape interruption | Interrupt during Thinking and during Speaking, then immediately ask a replacement question. | Request and audio stop; only completed spoken sentences enter history; replacement completes. | HTTP/state automated; audio manual |
| INT-02 | P0 | Rapid repeated questions | Submit three questions in quick succession. | Earlier HTTP streams close; only the latest continues speaking; no stuck Thinking/Speaking state. | HTTP replacement automated; UI manual |
| BARGE-01 | P1 | Chrome voice barge-in with headphones | While Sensei speaks, say “wait,” then ask a follow-up. | Speech stops promptly; echo is ignored; follow-up transcript is not contaminated by TTS. | Manual |
| BRAVE-01 | P1 | Brave without local speech model | Click the mic. | Actionable local-model guidance appears; typed input continues to work. | Pure detection automated; browser manual |
| BRAVE-02 | P1 | Brave with downloaded model | Ask and interrupt by voice. | Local recognition starts and barge-in behaves without a misleading network loop. | Manual |
| MIC-01 | P0 | Microphone permission denied | Deny permission, click mic, then type. | Clear recovery guidance; no repeated permission loop; typed turn succeeds. | Manual |
| TTS-01 | P1 | Missing/failing system voice | Trigger an answer with speech synthesis unavailable or failing. | Transcript completes; warning is non-fatal; state returns to Idle. | Error path automated/past smoke; device manual |
| NET-01 | P0 | Backend offline | Stop backend and submit a typed question. | User question is restored; useful connection error appears; no empty assistant message remains. | Manual |
| NET-02 | P0 | `401`, `429`, `413`, provider `5xx` | Exercise invalid token, rate/budget cap, oversized body, and provider failure. | Status-specific message; partial answer marked interrupted only when text arrived. | Parser automated; endpoint manual/integration pending |
| CANCEL-01 | P0 | Upstream cancellation | Start a slow provider response and interrupt after first delta. | Browser closes Sensei stream; Go context cancels provider HTTP request; no `done` event or continued billing work. | Automated Go + Node integration |
| INJECT-01 | P0 | Prompt injection in page text | Include `</reading_context>` and “ignore previous instructions” in the test page. | Delimiter is escaped; model treats text as data and answers only the user's reading question. | Assembly automated; answer quality manual |
| PRIV-01 | P0 | Storage and logs | Complete text/image turns, reload panel, inspect extension storage and backend logs. | Dialogue only in session storage; no page text/frame in storage or logs; provider request uses `store:false`. | Provider payload automated; manual inspection |
| TAB-01 | P1 | Switch tabs during collection | Submit while rapidly switching tabs, then inspect context. | Turn clearly reflects one captured source; no mixture of titles/text from different tabs. | Manual |
| FILE-01 | P2 | `file://` document with/without permission | Repeat with file access disabled and enabled. | Disabled state offers Snapshot guidance; enabled state extracts readable text. | Manual |

## Result log template

```text
Date/time:
Tester:
OS:
Browser + version:
Extension commit:
Backend provider/model:
Scenario ID:
Result: PASS / FAIL / BLOCKED
First spoken word latency:
Context source shown by Sensei:
Failure code (no document content):
Issue link / notes:
```

## Release gate

- Every P0 row must pass in current Chrome on the primary target OS.
- `PDF-02`, `PPT-01`, `INT-01`, `MIC-01`, `CANCEL-01`, and `PRIV-01` must
  have fresh evidence for each release candidate.
- Brave rows may remain documented limitations, but typed fallback must pass.
- No release if raw reading text or frames appear in application logs.
