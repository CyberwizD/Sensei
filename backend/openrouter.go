package main

import (
	"net/http"
	"os"
	"strings"
	"time"
)

const defaultOpenRouterModel = "nvidia/nemotron-3.5-super-vl:free"

// openRouterProvider reuses the OpenAI-compatible Responses API transport while
// keeping OpenRouter credentials, routing controls, and configuration explicit.
type openRouterProvider struct {
	*openAIProvider
}

func newOpenRouterProviderFromEnv() (*openRouterProvider, error) {
	apiKey := strings.TrimSpace(os.Getenv("OPENROUTER_API_KEY"))
	if apiKey == "" {
		return nil, &providerError{
			Code:    "missing_api_key",
			Message: "OPENROUTER_API_KEY is required when SENSEI_PROVIDER=openrouter",
		}
	}

	dataCollection := strings.ToLower(env("SENSEI_OPENROUTER_DATA_COLLECTION", "deny"))
	if dataCollection != "allow" && dataCollection != "deny" {
		return nil, &providerError{
			Code:    "bad_provider_config",
			Message: "SENSEI_OPENROUTER_DATA_COLLECTION must be allow or deny",
		}
	}
	providerOptions := map[string]any{"data_collection": dataCollection}
	if envBool("SENSEI_OPENROUTER_ZDR", false) {
		providerOptions["zdr"] = true
	}

	headers := map[string]string{
		"X-Title": env("SENSEI_OPENROUTER_APP_NAME", "Sensei"),
	}
	if siteURL := strings.TrimSpace(os.Getenv("SENSEI_OPENROUTER_SITE_URL")); siteURL != "" {
		headers["HTTP-Referer"] = siteURL
	}

	return &openRouterProvider{openAIProvider: &openAIProvider{
		apiKey:          apiKey,
		baseURL:         strings.TrimRight(env("SENSEI_OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"), "/"),
		model:           env("SENSEI_OPENROUTER_MODEL", defaultOpenRouterModel),
		models:          openRouterFallbackModels(),
		maxOutputTokens: envInt("SENSEI_MAX_OUTPUT_TOKENS", 1200),
		reasoningEffort: env("SENSEI_OPENROUTER_REASONING_EFFORT", "low"),
		reasoningTokens: envNonNegativeInt("SENSEI_OPENROUTER_REASONING_TOKENS", 256),
		timeout:         envDuration("SENSEI_PROVIDER_TIMEOUT_MS", 90*time.Second),
		client:          &http.Client{},
		extraHeaders:    headers,
		providerOptions: providerOptions,
	}}, nil
}

func openRouterFallbackModels() []string {
	raw, configured := os.LookupEnv("SENSEI_OPENROUTER_FALLBACK_MODELS")
	if !configured {
		raw = "openrouter/free"
	}
	models := make([]string, 0, 2)
	seen := map[string]bool{env("SENSEI_OPENROUTER_MODEL", defaultOpenRouterModel): true}
	for _, value := range strings.Split(raw, ",") {
		model := strings.TrimSpace(value)
		if model != "" && !seen[model] {
			models = append(models, model)
			seen[model] = true
		}
	}
	return models
}
