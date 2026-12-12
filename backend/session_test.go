package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAutomaticDeviceSessionAuthorizesTurns(t *testing.T) {
	t.Setenv("SENSEI_TOKEN_SIGNING_KEY", strings.Repeat("s", 32))
	t.Setenv("SENSEI_DEV_TOKEN", "")
	request := httptest.NewRequest(http.MethodPost, "/v1/session", strings.NewReader(`{"installationId":"install-test-1234"}`))
	request.RemoteAddr = "192.0.2.55:1234"
	recorder := httptest.NewRecorder()
	handleSession(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		Token          string `json:"token"`
		InstallationID string `json:"installationId"`
		ExpiresAt      string `json:"expiresAt"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Token == "" || response.InstallationID != "install-test-1234" || response.ExpiresAt == "" {
		t.Fatalf("session response = %+v", response)
	}

	turnRequest := httptest.NewRequest(http.MethodPost, "/v1/turn", nil)
	turnRequest.Header.Set("Authorization", "Bearer "+response.Token)
	if !authorized(turnRequest) {
		t.Fatal("issued token was not authorized")
	}
	principal, ok := authPrincipal(turnRequest)
	if !ok || principal != "device:install-test-1234" {
		t.Fatalf("principal = %q, ok = %t", principal, ok)
	}
}

func TestDeviceSessionRejectsTamperedAndExpiredTokens(t *testing.T) {
	t.Setenv("SENSEI_TOKEN_SIGNING_KEY", strings.Repeat("s", 32))
	valid, err := signDeviceToken(deviceClaims{
		InstallationID: "install-test-1234",
		IssuedAt:       time.Now().Add(-time.Hour).Unix(),
		ExpiresAt:      time.Now().Add(time.Hour).Unix(),
	}, []byte(strings.Repeat("s", 32)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyDeviceToken(valid + "x"); err == nil {
		t.Fatal("tampered token was accepted")
	}
	expired, err := signDeviceToken(deviceClaims{
		InstallationID: "install-test-1234",
		IssuedAt:       time.Now().Add(-2 * time.Hour).Unix(),
		ExpiresAt:      time.Now().Add(-time.Hour).Unix(),
	}, []byte(strings.Repeat("s", 32)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyDeviceToken(expired); err == nil {
		t.Fatal("expired token was accepted")
	}
}

func TestSessionEndpointFailsClosedWithoutSigningKey(t *testing.T) {
	t.Setenv("SENSEI_TOKEN_SIGNING_KEY", "")
	request := httptest.NewRequest(http.MethodPost, "/v1/session", strings.NewReader(`{"installationId":"install-test-1234"}`))
	recorder := httptest.NewRecorder()
	handleSession(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
}
