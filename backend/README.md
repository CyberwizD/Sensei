# Sensei Go backend

The backend supports three providers behind the same streaming contract:

- `mock` — default when no API key is present; canned local responses for UI development.
- `openrouter` — defaults to the free multimodal Nemotron 3.5 Super VL endpoint.
- `openai` — real streaming explanations and image understanding through the Responses API.

Explicit verbatim requests are served directly from the source-preserving text
captured by the extension. They do not call a model, so wording stays exact and
the turn does not consume provider output tokens.

Read [`../docs/BACKEND.md`](../docs/BACKEND.md) for the request/response schema,
prompt rules, cancellation semantics, and guardrails.

## Run with the mock provider

```bash
cd backend
GOWORK=off go run .
```

## Run with OpenAI

```bash
cd backend
SENSEI_PROVIDER=openai \
OPENAI_API_KEY=your-project-key \
SENSEI_DEV_TOKEN=choose-a-session-secret \
GOWORK=off go run .
```

Put the same `SENSEI_DEV_TOKEN` value in the extension's Settings. Never put
`OPENAI_API_KEY` in the extension.

The adapter uses `gpt-6.2-sol` by default. Override it when needed:

```bash
SENSEI_OPENAI_MODEL=gpt-6.2-astra
```

## Run with OpenRouter (recommended for prototype testing)

First revoke any key that has been pasted into chat, source control, logs, or a
terminal recording. Create a fresh key and expose it only to the backend process:

```bash
cd backend
export OPENROUTER_API_KEY=your-new-private-key
SENSEI_PROVIDER=openrouter \
SENSEI_DEV_TOKEN=choose-a-session-secret \
GOWORK=off go run .
```

The default model is `nvidia/nemotron-3.5-super-vl:free`. It accepts the text
and image payloads Sensei sends. The backend uses OpenRouter's Responses API so
the existing streaming and cancellation path stays intact. It requests low
reasoning effort and emits only final answer text; reasoning items are not
forwarded to the extension.

OpenRouter requests default to `provider.data_collection: "deny"`. Optional ZDR
enforcement is stricter and may reject a request when the selected model has no
eligible endpoint:

```bash
SENSEI_OPENROUTER_ZDR=true
```

The current free Nemotron endpoint requires OpenRouter's free-model training
policy. For non-sensitive prototype material, set this on Render and enable the
matching option in OpenRouter's Privacy settings:

```bash
SENSEI_OPENROUTER_DATA_COLLECTION=allow
```

Nemotron remains the primary model. `openrouter/free` is the default secondary
model so image turns can continue when NVIDIA's vision or safety service is
temporarily unavailable.

## Automatic extension sessions

Production builds of the extension already point to the managed Sensei backend.
Set a random signing key on Render to let each extension installation obtain its
own 30-day bearer token automatically:

```bash
SENSEI_TOKEN_SIGNING_KEY=at-least-32-random-characters
```

Generate one with `openssl rand -hex 32`. Keep it only in Render's environment
settings. `POST /v1/session` is rate-limited and never returns this signing key.
`SENSEI_DEV_TOKEN` remains an optional developer override and is not shipped in
the extension.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SENSEI_PROVIDER` | `openrouter` when its key exists, then `openai`, otherwise `mock` | Provider selection. |
| `OPENROUTER_API_KEY` | — | OpenRouter key, server-side only. |
| `SENSEI_OPENROUTER_MODEL` | `nvidia/nemotron-3.5-super-vl:free` | OpenRouter text-and-vision model. |
| `SENSEI_OPENROUTER_FALLBACK_MODELS` | `openrouter/free` | Comma-separated model fallback chain. Empty disables cross-model fallback. |
| `SENSEI_OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter API base URL. |
| `SENSEI_OPENROUTER_REASONING_EFFORT` | `low` | Bounds reasoning latency for spoken explanations. |
| `SENSEI_OPENROUTER_REASONING_TOKENS` | `256` | Hard reasoning-token budget. Set `0` to use `SENSEI_OPENROUTER_REASONING_EFFORT` instead. |
| `SENSEI_OPENROUTER_DATA_COLLECTION` | `deny` | `deny` excludes endpoints OpenRouter marks as collecting user data; `allow` opts out of that filter. |
| `SENSEI_OPENROUTER_ZDR` | `false` | When `true`, require an OpenRouter ZDR-eligible endpoint. |
| `SENSEI_OPENROUTER_APP_NAME` | `Sensei` | Optional OpenRouter attribution title. |
| `SENSEI_OPENROUTER_SITE_URL` | empty | Optional OpenRouter `HTTP-Referer` attribution URL. |
| `OPENAI_API_KEY` | — | OpenAI project key, server-side only. |
| `SENSEI_OPENAI_MODEL` | `gpt-6.2-sol` | Text-and-vision model. |
| `SENSEI_OPENAI_BASE_URL` | `https://api.openai.com/v1` | Responses API base URL; useful for protocol tests or compatible gateways. |
| `SENSEI_OPENAI_REASONING_EFFORT` | `low` | Keeps first-word latency appropriate for spoken explanations. |
| `SENSEI_MAX_OUTPUT_TOKENS` | `1200` | Hard provider output ceiling, including reasoning tokens. |
| `SENSEI_DAILY_TURN_LIMIT` | `200` for real providers | In-memory daily model-call cap per token/IP. Set `0` to disable. |
| `SENSEI_PROVIDER_TIMEOUT_MS` | `90000` | Upstream turn timeout. |
| `SENSEI_DEV_TOKEN` | empty | Optional bearer token required from the extension. Use one outside localhost. |
| `SENSEI_TOKEN_SIGNING_KEY` | empty | Enables automatic signed per-install sessions. Must be at least 32 characters. |
| `SENSEI_ADDR` | `127.0.0.1:8787` | Listen address. |
| `SENSEI_MOCK_DELAY_MS` | `40` | Delay between mock chunks. |

Responses API requests are stateless (`store: false`) and send bounded
conversation history on every turn. OpenRouter still forwards inputs to the
selected inference provider. Its data-collection and ZDR routing controls depend
on eligible provider endpoints; neither `store: false` nor a routing label is an
independent guarantee of provider compliance.

## Implemented safeguards

- SSE `meta → delta* → done` streaming.
- Client cancellation propagates through the Go request context to the provider.
- Source text and frames are never logged.
- Bounded body, utterance, context, image, history, and output sizes.
- Per-session/IP minute rate limiting.
- Optional constant-time bearer authentication.
- Prompt-injection delimiters with escaped document text.
- `store: false` on every Responses API request.
- OpenRouter data-collection filtering, with optional ZDR enforcement.
- Cross-model fallback for temporary provider/image outages.
- Rate-limited automatic per-install session provisioning with signed expiring tokens.
- Exact local handling for explicit verbatim reading.
- Protocol, vision-payload, race, and cancellation integration tests.

## Remaining production hardening

1. Replace the in-memory rate limiter with shared persistent per-user budgets.
2. Replace anonymous device sessions with real accounts before billing or subscriptions.
3. Put TLS and a buffering-disabled reverse proxy in front of the service.
4. Add content-free latency, failure, token, and cost telemetry.
5. Confirm the provider retention policy required for the intended users.

`GOWORK=off` avoids a parent `go.work` that references unrelated modules.
