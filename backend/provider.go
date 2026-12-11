package main

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

type providerUsage struct {
	InputTokens  int `json:"inputTokens,omitempty"`
	OutputTokens int `json:"outputTokens,omitempty"`
	InputChars   int `json:"inputChars,omitempty"`
	OutputChars  int `json:"outputChars,omitempty"`
}

type turnProvider interface {
	Model() string
	Mock() bool
	Stream(context.Context, *turnRequest, func(string) error) (providerUsage, error)
}

type providerError struct {
	Code    string
	Message string
}

func (e *providerError) Error() string { return e.Message }

func newProviderFromEnv(delay time.Duration) (turnProvider, error) {
	providerName := strings.ToLower(strings.TrimSpace(os.Getenv("SENSEI_PROVIDER")))
	if providerName == "" {
		if strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY")) != "" {
			providerName = "openrouter"
		} else if strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != "" {
			providerName = "openai"
		} else {
			providerName = "mock"
		}
	}

	switch providerName {
	case "mock":
		return &mockProvider{delay: delay}, nil
	case "openai":
		return newOpenAIProviderFromEnv()
	case "openrouter":
		return newOpenRouterProviderFromEnv()
	default:
		return nil, &providerError{
			Code:    "bad_provider",
			Message: "unsupported SENSEI_PROVIDER: " + providerName,
		}
	}
}

type mockProvider struct {
	delay time.Duration
}

func (p *mockProvider) Model() string { return "mock-sensei-1" }
func (p *mockProvider) Mock() bool    { return true }

func (p *mockProvider) Stream(
	ctx context.Context,
	req *turnRequest,
	send func(string) error,
) (providerUsage, error) {
	reply := buildReply(req)
	chunks := chunkText(reply, 24)
	if len(chunks) == 0 {
		return providerUsage{}, &providerError{Code: "empty_reply", Message: "Mock reply generator produced no text."}
	}

	ticker := time.NewTicker(p.delay)
	defer ticker.Stop()
	for _, chunk := range chunks {
		select {
		case <-ctx.Done():
			return providerUsage{}, ctx.Err()
		case <-ticker.C:
		}
		if err := send(chunk); err != nil {
			return providerUsage{}, err
		}
	}

	contextChars := contextRuneCount(&req.Context)
	return providerUsage{
		InputChars:  len([]rune(req.Utterance)) + contextChars,
		OutputChars: len([]rune(reply)),
	}, nil
}

func streamVerbatim(
	ctx context.Context,
	req *turnRequest,
	send func(string) error,
) (providerUsage, error) {
	content := req.Context.SelectionVerbatim
	if content == "" {
		content = req.Context.FocusedVerbatim
	}
	if content == "" {
		content = firstContent(&req.Context)
	}
	if content == "" {
		content = "I don't have a passage to read yet. Select the text on the page, then ask me again."
	}
	content = truncateRunes(content, 1400)

	for _, chunk := range chunkText(content, 120) {
		select {
		case <-ctx.Done():
			return providerUsage{}, ctx.Err()
		default:
		}
		if err := send(chunk); err != nil {
			return providerUsage{}, err
		}
	}
	return providerUsage{
		InputChars:  len([]rune(req.Utterance)) + contextRuneCount(&req.Context),
		OutputChars: len([]rune(content)),
	}, nil
}

func envInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	number, err := strconv.Atoi(value)
	if err != nil || number < 1 {
		return fallback
	}
	return number
}

func envNonNegativeInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	number, err := strconv.Atoi(value)
	if err != nil || number < 0 {
		return fallback
	}
	return number
}

func envBool(key string, fallback bool) bool {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func asProviderError(err error) *providerError {
	var typed *providerError
	if errors.As(err, &typed) {
		return typed
	}
	return &providerError{Code: "provider_error", Message: "The model provider disconnected before completing the answer."}
}
