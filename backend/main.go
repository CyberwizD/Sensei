// Sensei backend — development stub.
//
// This is deliberately NOT a production proxy. It implements the streaming
// contract in docs/BACKEND.md with canned, non-AI answers so the extension can
// be tested end to end (SSE, TTS, interruption, frame upload) before the real
// Go backend is wired to a model provider.
//
// Replace buildReply with your provider call and keep the request validation,
// rate limiting, and ephemeral handling patterns. Never log page text, frames,
// or API keys.

package main

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxBodyBytes      = 32 << 20 // 32 MiB (JPEG frames are base64 in JSON)
	maxUtteranceRunes = 4000
	maxContextRunes   = 120_000
	maxImageChars     = 16 << 20
	rateLimit         = 40
	rateWindow        = time.Minute
)

type contextPayload struct {
	Source            string   `json:"source"`
	Title             string   `json:"title"`
	URL               string   `json:"url"`
	Selection         string   `json:"selection"`
	SelectionVerbatim string   `json:"selectionVerbatim"`
	FocusedText       string   `json:"focusedText"`
	FocusedVerbatim   string   `json:"focusedVerbatim"`
	FocusKind         string   `json:"focusKind"`
	VisibleText       string   `json:"visibleText"`
	PageText          string   `json:"pageText"`
	DocKind           string   `json:"docKind"`
	Headings          []string `json:"headings"`
}

type turn struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type imageMeta struct {
	Kind  string `json:"kind"`
	Label string `json:"label"`
}

type clientInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type turnRequest struct {
	SessionID   string         `json:"sessionId"`
	TurnID      string         `json:"turnId"`
	Utterance   string         `json:"utterance"`
	Mode        string         `json:"mode"`
	Context     contextPayload `json:"context"`
	Image       string         `json:"image"`
	ImageMeta   *imageMeta     `json:"imageMeta"`
	RecentTurns []turn         `json:"recentTurns"`
	Client      clientInfo     `json:"client"`
}

type rateBucket struct {
	count int
	start time.Time
}

type dailyBucket struct {
	count int
	day   string
}

var limiter = struct {
	sync.Mutex
	buckets map[string]*rateBucket
}{buckets: make(map[string]*rateBucket)}

var dailyLimiter = struct {
	sync.Mutex
	buckets map[string]*dailyBucket
}{buckets: make(map[string]*dailyBucket)}

func main() {
	addr := env("SENSEI_ADDR", "127.0.0.1:8787")
	delay := envDuration("SENSEI_MOCK_DELAY_MS", 40*time.Millisecond)
	if delay <= 0 {
		delay = time.Millisecond
	}
	provider, err := newProviderFromEnv(delay)
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		handleHealth(w, r, provider)
	})
	mux.HandleFunc("/v1/turn", func(w http.ResponseWriter, r *http.Request) {
		handleTurn(w, r, provider)
	})

	server := &http.Server{
		Addr:              addr,
		Handler:           withCORS(withLogging(mux)),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       120 * time.Second,
		// No WriteTimeout: SSE connections stay open for the length of a turn.
	}

	log.Printf("Sensei dev backend listening on http://%s", addr)
	log.Printf("  health:  GET  /health")
	log.Printf("  turn:    POST /v1/turn  (SSE)")
	log.Printf("  model:   %s (mock=%t)", provider.Model(), provider.Mock())
	if os.Getenv("SENSEI_DEV_TOKEN") != "" {
		log.Printf("  auth:    bearer token required")
	} else {
		log.Printf("  auth:    disabled (set SENSEI_DEV_TOKEN to enable)")
	}
	if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
}

func handleHealth(w http.ResponseWriter, r *http.Request, provider turnProvider) {
	if r.Method != http.MethodGet {
		methodNotAllowed(w, http.MethodGet)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"service": "sensei-backend",
		"mock":    provider.Mock(),
		"model":   provider.Model(),
		"time":    time.Now().UTC().Format(time.RFC3339),
	})
}

func handleTurn(w http.ResponseWriter, r *http.Request, provider turnProvider) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	if !authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error": map[string]string{
				"code":    "unauthorized",
				"message": "Missing or invalid bearer token.",
			},
		})
		return
	}

	allowed, retryAfter := allowRequest(rateKey(r), rateLimit, rateWindow)
	if !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error": map[string]string{
				"code":    "rate_limited",
				"message": "Too many turns in this session. Wait a moment and try again.",
			},
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	var req turnRequest
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "bad_json", "message": "Invalid JSON body: " + err.Error()},
		})
		return
	}

	req.Utterance = strings.TrimSpace(req.Utterance)
	if req.Utterance == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "empty_utterance", "message": "utterance is required"},
		})
		return
	}
	if utf8.RuneCountInString(req.Utterance) > maxUtteranceRunes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": map[string]string{"code": "utterance_too_long", "message": "utterance is too long"},
		})
		return
	}
	if len(req.Image) > maxImageChars {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": map[string]string{"code": "image_too_large", "message": "image payload is too large"},
		})
		return
	}
	if req.Image != "" && !strings.HasPrefix(req.Image, "data:image/") {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "bad_image", "message": "image must be a data:image/... URL"},
		})
		return
	}

	contextRunes := contextRuneCount(&req.Context)
	if contextRunes > maxContextRunes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{
			"error": map[string]string{"code": "context_too_large", "message": "context is too large"},
		})
		return
	}

	if req.TurnID == "" {
		req.TurnID = fmt.Sprintf("stub-%d", time.Now().UnixNano())
	}
	if req.SessionID == "" {
		req.SessionID = "anonymous"
	}
	if !provider.Mock() && !wantsVerbatim(&req) {
		dailyLimit := envNonNegativeInt("SENSEI_DAILY_TURN_LIMIT", 200)
		if dailyLimit > 0 && !allowDailyRequest(rateKey(r), dailyLimit) {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"error": map[string]string{
					"code":    "budget_exceeded",
					"message": "This session's daily model-turn budget has been reached.",
				},
			})
			return
		}
	}

	log.Printf(
		"turn session=%s turn=%s mode=%s utterance=%d chars context=%d chars image=%d chars client=%s/%s",
		shortID(req.SessionID), shortID(req.TurnID), defaultMode(req.Mode),
		utf8.RuneCountInString(req.Utterance), contextRunes, len(req.Image),
		req.Client.Name, req.Client.Version,
	)

	responseMode := "explain"
	if wantsVerbatim(&req) {
		responseMode = "verbatim"
	}
	started := time.Now()

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	flusher, ok := w.(http.Flusher)
	if !ok {
		log.Printf("response writer does not support flushing")
		return
	}

	stream := &sseWriter{w: w, flusher: flusher}
	err := stream.send("meta", map[string]any{
		"turnId":       req.TurnID,
		"model":        provider.Model(),
		"mock":         provider.Mock(),
		"image":        req.Image != "",
		"imageKB":      len(req.Image) * 3 / 4 / 1024,
		"contextChars": contextRunes,
		"responseMode": responseMode,
		"startedAt":    started.UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return
	}

	sendDelta := func(chunk string) error {
		return stream.send("delta", map[string]string{"text": chunk})
	}
	var usage providerUsage
	if responseMode == "verbatim" {
		usage, err = streamVerbatim(r.Context(), &req, sendDelta)
	} else {
		usage, err = provider.Stream(r.Context(), &req, sendDelta)
	}
	if err != nil {
		if r.Context().Err() != nil {
			log.Printf("turn %s aborted by client", shortID(req.TurnID))
			return
		}
		providerErr := asProviderError(err)
		_ = stream.send("error", map[string]string{
			"code":    providerErr.Code,
			"message": providerErr.Message,
		})
		return
	}

	if err := stream.send("done", map[string]any{
		"turnId":     req.TurnID,
		"mock":       provider.Mock(),
		"usage":      usage,
		"durationMs": time.Since(started).Milliseconds(),
	}); err != nil {
		return
	}
}

func contextRuneCount(ctx *contextPayload) int {
	return utf8.RuneCountInString(ctx.Selection) +
		utf8.RuneCountInString(ctx.SelectionVerbatim) +
		utf8.RuneCountInString(ctx.FocusedText) +
		utf8.RuneCountInString(ctx.FocusedVerbatim) +
		utf8.RuneCountInString(ctx.VisibleText) +
		utf8.RuneCountInString(ctx.PageText)
}

func chunkText(text string, maxRunes int) []string {
	if maxRunes < 1 || strings.TrimSpace(text) == "" {
		return nil
	}
	runes := []rune(text)
	chunks := make([]string, 0, (len(runes)+maxRunes-1)/maxRunes)
	for start := 0; start < len(runes); start += maxRunes {
		end := start + maxRunes
		if end > len(runes) {
			end = len(runes)
		}
		chunks = append(chunks, string(runes[start:end]))
	}
	return chunks
}

type sseWriter struct {
	w       http.ResponseWriter
	flusher http.Flusher
}

func (s *sseWriter) send(event string, value any) error {
	payload, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", event, payload); err != nil {
		return err
	}
	s.flusher.Flush()
	return nil
}

func buildReply(req *turnRequest) string {
	content := firstContent(&req.Context)

	if wantsVerbatim(req) {
		if req.Context.SelectionVerbatim != "" {
			content = req.Context.SelectionVerbatim
		} else if req.Context.FocusedVerbatim != "" {
			content = req.Context.FocusedVerbatim
		}
		if content == "" {
			return "I don't have a passage to read yet. Select the text on the page, or turn on Watch window and share the document, then ask me again."
		}
		return truncateRunes(content, 1400)
	}

	if content == "" && req.Image == "" {
		return "I don't have any reading context yet. Open a page with text, select a passage, or turn on Watch window and share a PDF, Word, or slide window. Then ask me again."
	}

	var parts strings.Builder

	if req.Image != "" {
		parts.WriteString("The frame came through. ")
	}

	if content != "" {
		if req.Context.Selection != "" {
			parts.WriteString("Focusing on what you selected: ")
		} else if req.Context.FocusedText != "" {
			parts.WriteString("Focusing on the passage in view: ")
		} else if req.Context.Title != "" {
			parts.WriteString("From “")
			parts.WriteString(truncateRunes(req.Context.Title, 90))
			parts.WriteString("”: ")
		}
		parts.WriteString(firstSentences(content, 560))
		parts.WriteString(" The main thing to hold onto is how the pieces connect, not every detail at once. ")
	} else {
		parts.WriteString("This dev stub received the image but cannot analyze it without a vision model wired into the backend. ")
	}

	lower := strings.ToLower(req.Utterance)
	switch {
	case strings.Contains(lower, "simpler") || strings.Contains(lower, "example"):
		parts.WriteString("A simpler way to hold it: start with the main claim, then ask what each step is doing to support that claim. ")
	case strings.Contains(lower, "why"):
		parts.WriteString("The “why” usually sits in the link between the setup and the conclusion; look for the sentence that explains what changes because of it. ")
	}

	parts.WriteString("Want me to read a specific passage word for word, or unpack the step that feels least clear?")
	return strings.Join(strings.Fields(parts.String()), " ")
}

func wantsVerbatim(req *turnRequest) bool {
	if strings.EqualFold(req.Mode, "verbatim") {
		return true
	}
	lower := strings.ToLower(req.Utterance)
	hasRead := strings.Contains(lower, "read")
	hasExplicit := strings.Contains(lower, "out loud") ||
		strings.Contains(lower, "aloud") ||
		strings.Contains(lower, "verbatim") ||
		strings.Contains(lower, "word for word") ||
		strings.Contains(lower, "exactly")
	return hasRead && hasExplicit
}

func firstContent(ctx *contextPayload) string {
	for _, value := range []string{ctx.Selection, ctx.FocusedText, ctx.VisibleText, ctx.PageText} {
		value = strings.Join(strings.Fields(value), " ")
		if value != "" {
			return value
		}
	}
	return ""
}

func firstSentences(text string, maxRunes int) string {
	text = strings.Join(strings.Fields(text), " ")
	runes := []rune(text)
	if len(runes) <= maxRunes {
		return text
	}
	cut := string(runes[:maxRunes])
	if index := strings.LastIndexAny(cut, ".!?"); index > maxRunes/3 {
		return strings.TrimSpace(cut[:index+1])
	}
	if index := strings.LastIndex(cut, " "); index > 0 {
		cut = cut[:index]
	}
	return strings.TrimSpace(cut) + "…"
}

func truncateRunes(text string, maxRunes int) string {
	runes := []rune(text)
	if len(runes) <= maxRunes {
		return text
	}
	return strings.TrimSpace(string(runes[:maxRunes])) + "…"
}

func defaultMode(mode string) string {
	if mode == "" {
		return "auto"
	}
	return mode
}

func shortID(value string) string {
	if len(value) <= 8 {
		return value
	}
	return value[:8]
}

func allowRequest(key string, limit int, window time.Duration) (bool, int) {
	limiter.Lock()
	defer limiter.Unlock()

	now := time.Now()
	bucket, exists := limiter.buckets[key]
	if !exists || now.Sub(bucket.start) >= window {
		limiter.buckets[key] = &rateBucket{count: 1, start: now}
		return true, 0
	}

	if bucket.count >= limit {
		retry := int(window.Seconds() - now.Sub(bucket.start).Seconds())
		if retry < 1 {
			retry = 1
		}
		return false, retry
	}

	bucket.count++
	return true, 0
}

func allowDailyRequest(key string, limit int) bool {
	dailyLimiter.Lock()
	defer dailyLimiter.Unlock()
	day := time.Now().UTC().Format("2006-01-02")
	bucket, exists := dailyLimiter.buckets[key]
	if !exists || bucket.day != day {
		dailyLimiter.buckets[key] = &dailyBucket{count: 1, day: day}
		return true
	}
	if bucket.count >= limit {
		return false
	}
	bucket.count++
	return true
}

func rateKey(r *http.Request) string {
	if auth := r.Header.Get("Authorization"); auth != "" {
		return "auth:" + auth
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || host == "" {
		host = r.RemoteAddr
	}
	return "ip:" + host
}

func authorized(r *http.Request) bool {
	expected := os.Getenv("SENSEI_DEV_TOKEN")
	if expected == "" {
		return true
	}
	header := r.Header.Get("Authorization")
	provided := strings.TrimPrefix(header, "Bearer ")
	if provided == header {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Sensei-Client")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Max-Age", "86400")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func withLogging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		next.ServeHTTP(w, r)
		if r.URL.Path == "/health" {
			return
		}
		log.Printf("%s %s from %s in %s", r.Method, r.URL.Path, r.RemoteAddr, time.Since(start).Round(time.Millisecond))
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func methodNotAllowed(w http.ResponseWriter, allowed string) {
	w.Header().Set("Allow", allowed)
	writeJSON(w, http.StatusMethodNotAllowed, map[string]any{
		"error": map[string]string{
			"code":    "method_not_allowed",
			"message": "Use " + allowed + " for this endpoint.",
		},
	})
}

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envDuration(key string, fallback time.Duration) time.Duration {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	milliseconds, err := strconv.Atoi(value)
	if err != nil || milliseconds < 0 {
		log.Printf("ignoring invalid %s=%q", key, value)
		return fallback
	}
	return time.Duration(milliseconds) * time.Millisecond
}
