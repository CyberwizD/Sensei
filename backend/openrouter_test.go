package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOpenRouterProviderStreamsVisionWithPrivateRouting(t *testing.T) {
	var received map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/responses" {
			t.Fatalf("path = %q", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer router-test-key" {
			t.Fatalf("Authorization = %q", got)
		}
		if got := r.Header.Get("X-Title"); got != "Sensei Test" {
			t.Fatalf("X-Title = %q", got)
		}
		if got := r.Header.Get("HTTP-Referer"); got != "https://sensei.test" {
			t.Fatalf("HTTP-Referer = %q", got)
		}
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			t.Fatal(err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"type\":\"response.output_text.delta\",\"delta\":\"A clear explanation.\"}\n\n"))
		_, _ = w.Write([]byte("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":31,\"output_tokens\":4}}}\n\n"))
	}))
	defer upstream.Close()

	t.Setenv("OPENROUTER_API_KEY", "router-test-key")
	t.Setenv("SENSEI_OPENROUTER_BASE_URL", upstream.URL)
	t.Setenv("SENSEI_OPENROUTER_APP_NAME", "Sensei Test")
	t.Setenv("SENSEI_OPENROUTER_SITE_URL", "https://sensei.test")
	t.Setenv("SENSEI_OPENROUTER_ZDR", "true")
	provider, err := newOpenRouterProviderFromEnv()
	if err != nil {
		t.Fatal(err)
	}

	req := &turnRequest{
		Utterance: "Explain this figure",
		Context:   contextPayload{FocusedText: "A labeled diagram."},
		Image:     "data:image/jpeg;base64,abc",
	}
	var output strings.Builder
	usage, err := provider.Stream(context.Background(), req, func(delta string) error {
		output.WriteString(delta)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if output.String() != "A clear explanation." {
		t.Fatalf("output = %q", output.String())
	}
	if usage.InputTokens != 31 || usage.OutputTokens != 4 {
		t.Fatalf("usage = %+v", usage)
	}

	if received["stream"] != true || received["store"] != false {
		t.Fatalf("core request fields = %#v", received)
	}
	models, ok := received["models"].([]any)
	if !ok || len(models) != 2 || models[0] != defaultOpenRouterModel || models[1] != "openrouter/free" {
		t.Fatalf("model fallback chain = %#v", received["models"])
	}
	providerOptions, ok := received["provider"].(map[string]any)
	if !ok || providerOptions["data_collection"] != "deny" || providerOptions["zdr"] != true {
		t.Fatalf("provider routing = %#v", received["provider"])
	}
	reasoning, ok := received["reasoning"].(map[string]any)
	if !ok || reasoning["max_tokens"] != float64(256) {
		t.Fatalf("reasoning = %#v", received["reasoning"])
	}
	encoded, _ := json.Marshal(received)
	if !strings.Contains(string(encoded), "input_image") || !strings.Contains(string(encoded), req.Image) {
		t.Fatalf("image missing from request: %s", encoded)
	}
}

func TestProviderAutoSelectsOpenRouter(t *testing.T) {
	t.Setenv("SENSEI_PROVIDER", "")
	t.Setenv("OPENROUTER_API_KEY", "router-test-key")
	t.Setenv("OPENAI_API_KEY", "openai-test-key")
	provider, err := newProviderFromEnv(0)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := provider.(*openRouterProvider); !ok {
		t.Fatalf("provider type = %T, want *openRouterProvider", provider)
	}
}

func TestOpenRouterRejectsInvalidDataPolicy(t *testing.T) {
	t.Setenv("OPENROUTER_API_KEY", "router-test-key")
	t.Setenv("SENSEI_OPENROUTER_DATA_COLLECTION", "sometimes")
	_, err := newOpenRouterProviderFromEnv()
	providerErr := asProviderError(err)
	if providerErr.Code != "bad_provider_config" {
		t.Fatalf("provider error = %+v", providerErr)
	}
}

func TestOpenRouterFallbackModelsCanBeDisabled(t *testing.T) {
	t.Setenv("SENSEI_OPENROUTER_FALLBACK_MODELS", "")
	if models := openRouterFallbackModels(); len(models) != 0 {
		t.Fatalf("fallback models = %#v, want none", models)
	}
}

func TestProviderErrorUsesNestedOpenRouterMessage(t *testing.T) {
	stream := strings.NewReader("data: {\"type\":\"error\",\"code\":\"provider_error\",\"message\":\"Provider returned error\",\"metadata\":{\"raw\":\"{\\\"error\\\":{\\\"message\\\":\\\"content safety screening is temporarily unavailable\\\"}}\"}}\n\n")
	_, err := readOpenAIStream(context.Background(), stream, func(string) error { return nil })
	providerErr := asProviderError(err)
	if providerErr.Message != "content safety screening is temporarily unavailable" {
		t.Fatalf("provider error = %+v", providerErr)
	}
}
