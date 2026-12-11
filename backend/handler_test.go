package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type countingProvider struct {
	calls int
}

func (p *countingProvider) Model() string { return "counting-test" }
func (p *countingProvider) Mock() bool    { return false }
func (p *countingProvider) Stream(
	_ context.Context,
	_ *turnRequest,
	_ func(string) error,
) (providerUsage, error) {
	p.calls++
	return providerUsage{}, nil
}

func TestVerbatimRequestBypassesModelProvider(t *testing.T) {
	t.Setenv("SENSEI_DEV_TOKEN", "")
	provider := &countingProvider{}
	body := `{"sessionId":"verbatim-test","turnId":"t1","utterance":"Read that out loud word for word","context":{"source":"selection","selection":"line one line two","selectionVerbatim":"line one\n  line two"}}`
	request := httptest.NewRequest(http.MethodPost, "/v1/turn", strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()

	handleTurn(response, request, provider)

	if provider.calls != 0 {
		t.Fatalf("provider called %d times for verbatim request", provider.calls)
	}
	result := response.Body.String()
	if !strings.Contains(result, `"responseMode":"verbatim"`) ||
		!strings.Contains(result, `"text":"line one\n  line two"`) {
		t.Fatalf("unexpected SSE response: %s", result)
	}
}

func TestHandlerRejectsMalformedAndEmptyRequests(t *testing.T) {
	t.Setenv("SENSEI_DEV_TOKEN", "")
	provider := &mockProvider{delay: time.Millisecond}
	tests := []struct {
		name   string
		body   string
		status int
		code   string
	}{
		{name: "malformed", body: `{`, status: http.StatusBadRequest, code: "bad_json"},
		{name: "empty utterance", body: `{}`, status: http.StatusBadRequest, code: "empty_utterance"},
		{name: "bad image", body: `{"utterance":"Explain","image":"https://example.test/a.jpg"}`, status: http.StatusBadRequest, code: "bad_image"},
	}

	for _, item := range tests {
		t.Run(item.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/v1/turn", strings.NewReader(item.body))
			response := httptest.NewRecorder()
			handleTurn(response, request, provider)
			if response.Code != item.status || !strings.Contains(response.Body.String(), item.code) {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
		})
	}
}
