package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

type openAIProvider struct {
	apiKey          string
	baseURL         string
	model           string
	models          []string
	maxOutputTokens int
	reasoningEffort string
	reasoningTokens int
	timeout         time.Duration
	client          *http.Client
	extraHeaders    map[string]string
	providerOptions map[string]any
}

func newOpenAIProviderFromEnv() (*openAIProvider, error) {
	apiKey := strings.TrimSpace(os.Getenv("OPENAI_API_KEY"))
	if apiKey == "" {
		return nil, &providerError{Code: "missing_api_key", Message: "OPENAI_API_KEY is required when SENSEI_PROVIDER=openai"}
	}
	baseURL := strings.TrimRight(env("SENSEI_OPENAI_BASE_URL", "https://api.openai.com/v1"), "/")
	return &openAIProvider{
		apiKey:          apiKey,
		baseURL:         baseURL,
		model:           env("SENSEI_OPENAI_MODEL", "gpt-6.2-sol"),
		maxOutputTokens: envInt("SENSEI_MAX_OUTPUT_TOKENS", 1200),
		reasoningEffort: env("SENSEI_OPENAI_REASONING_EFFORT", "low"),
		timeout:         envDuration("SENSEI_PROVIDER_TIMEOUT_MS", 90*time.Second),
		client:          &http.Client{},
	}, nil
}

func (p *openAIProvider) Model() string { return p.model }
func (p *openAIProvider) Mock() bool    { return false }

func (p *openAIProvider) Stream(
	ctx context.Context,
	req *turnRequest,
	send func(string) error,
) (providerUsage, error) {
	providerCtx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	content := []map[string]any{{"type": "input_text", "text": buildProviderPrompt(req)}}
	if req.Image != "" {
		content = append(content, map[string]any{
			"type":      "input_image",
			"image_url": req.Image,
			"detail":    "auto",
		})
	}
	reasoning := map[string]any{"effort": p.reasoningEffort}
	if p.reasoningTokens > 0 {
		reasoning = map[string]any{"max_tokens": p.reasoningTokens}
	}
	payload := map[string]any{
		"model":             p.model,
		"store":             false,
		"stream":            true,
		"max_output_tokens": p.maxOutputTokens,
		"reasoning":         reasoning,
		"input": []map[string]any{
			{
				"role":    "developer",
				"content": []map[string]string{{"type": "input_text", "text": senseiSystemPrompt}},
			},
			{"role": "user", "content": content},
		},
	}
	if len(p.models) > 0 {
		payload["models"] = append([]string{p.model}, p.models...)
		delete(payload, "model")
	}
	if len(p.providerOptions) > 0 {
		payload["provider"] = p.providerOptions
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return providerUsage{}, err
	}

	httpReq, err := http.NewRequestWithContext(providerCtx, http.MethodPost, p.baseURL+"/responses", bytes.NewReader(body))
	if err != nil {
		return providerUsage{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+p.apiKey)
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")
	for name, value := range p.extraHeaders {
		if value != "" {
			httpReq.Header.Set(name, value)
		}
	}

	response, err := p.client.Do(httpReq)
	if err != nil {
		if providerCtx.Err() != nil {
			return providerUsage{}, providerCtx.Err()
		}
		return providerUsage{}, &providerError{Code: "provider_unreachable", Message: "Could not reach the model provider."}
	}
	defer response.Body.Close()

	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := readProviderError(response.Body)
		code := "provider_error"
		if response.StatusCode == http.StatusTooManyRequests {
			code = "rate_limited"
		} else if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
			code = "provider_auth"
		}
		return providerUsage{}, &providerError{Code: code, Message: message}
	}

	return readOpenAIStream(providerCtx, response.Body, send)
}

func readOpenAIStream(
	ctx context.Context,
	body io.Reader,
	send func(string) error,
) (providerUsage, error) {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 64*1024), 2*1024*1024)
	var dataLines []string
	var usage providerUsage
	receivedText := false

	process := func() error {
		if len(dataLines) == 0 {
			return nil
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = dataLines[:0]
		if payload == "[DONE]" {
			return nil
		}
		var event struct {
			Type     string `json:"type"`
			Delta    string `json:"delta"`
			Message  string `json:"message"`
			Code     string `json:"code"`
			Metadata struct {
				Raw string `json:"raw"`
			} `json:"metadata"`
			Response struct {
				Status string `json:"status"`
				Error  *struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
				Usage struct {
					InputTokens  int `json:"input_tokens"`
					OutputTokens int `json:"output_tokens"`
				} `json:"usage"`
				IncompleteDetails *struct {
					Reason string `json:"reason"`
				} `json:"incomplete_details"`
			} `json:"response"`
		}
		if err := json.Unmarshal([]byte(payload), &event); err != nil {
			return nil
		}
		switch event.Type {
		case "response.output_text.delta":
			if event.Delta != "" {
				receivedText = true
				return send(event.Delta)
			}
		case "response.completed":
			usage.InputTokens = event.Response.Usage.InputTokens
			usage.OutputTokens = event.Response.Usage.OutputTokens
		case "response.failed":
			if event.Response.Error != nil {
				return &providerError{Code: event.Response.Error.Code, Message: event.Response.Error.Message}
			}
			return &providerError{Code: "model_error", Message: "The model failed to produce a response."}
		case "response.incomplete":
			usage.InputTokens = event.Response.Usage.InputTokens
			usage.OutputTokens = event.Response.Usage.OutputTokens
			// Reasoning tokens count against max_output_tokens. Some models can
			// therefore emit a useful spoken answer and then report an incomplete
			// response. Preserve that answer as a successful turn; treating it as
			// a failure makes the client cancel text-to-speech that is already
			// queued. An incomplete response with no readable text remains an
			// error below.
			if receivedText {
				return nil
			}
			reason := "unknown reason"
			if event.Response.IncompleteDetails != nil && event.Response.IncompleteDetails.Reason != "" {
				reason = event.Response.IncompleteDetails.Reason
			}
			return &providerError{
				Code:    "incomplete_response",
				Message: "The model stopped before completing the answer (" + reason + ").",
			}
		case "error":
			return &providerError{
				Code:    fallbackString(event.Code, "provider_error"),
				Message: providerErrorMessage(event.Message, event.Metadata.Raw),
			}
		}
		return nil
	}

	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return providerUsage{}, ctx.Err()
		default:
		}
		line := scanner.Text()
		if line == "" {
			if err := process(); err != nil {
				return providerUsage{}, err
			}
			continue
		}
		if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx.Err() != nil {
			return providerUsage{}, ctx.Err()
		}
		return providerUsage{}, err
	}
	if err := process(); err != nil {
		return providerUsage{}, err
	}
	if !receivedText {
		return providerUsage{}, &providerError{Code: "empty_response", Message: "The model returned no readable text."}
	}
	return usage, nil
}

func readProviderError(body io.Reader) string {
	data, _ := io.ReadAll(io.LimitReader(body, 64*1024))
	var payload struct {
		Error struct {
			Message  string `json:"message"`
			Metadata struct {
				Raw string `json:"raw"`
			} `json:"metadata"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &payload) == nil && payload.Error.Message != "" {
		return providerErrorMessage(payload.Error.Message, payload.Error.Metadata.Raw)
	}
	if text := strings.TrimSpace(string(data)); text != "" {
		return text
	}
	return fmt.Sprintf("Model provider returned an error.")
}

func providerErrorMessage(message, raw string) string {
	var nested struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if raw != "" && json.Unmarshal([]byte(raw), &nested) == nil {
		if detail := strings.TrimSpace(nested.Error.Message); detail != "" {
			return truncateRunes(detail, 500)
		}
	}
	if message = strings.TrimSpace(message); message != "" {
		return truncateRunes(message, 500)
	}
	return "The model provider returned an error."
}

func fallbackString(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}
