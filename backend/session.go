package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	deviceTokenVersion = "v1"
	deviceTokenTTL     = 30 * 24 * time.Hour
	maxInstallationID  = 128
)

type deviceClaims struct {
	InstallationID string `json:"sub"`
	IssuedAt       int64  `json:"iat"`
	ExpiresAt      int64  `json:"exp"`
}

func sessionProvisioningEnabled() bool {
	return strings.TrimSpace(os.Getenv("SENSEI_TOKEN_SIGNING_KEY")) != ""
}

func handleSession(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	key, err := deviceSigningKey()
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": map[string]string{
				"code":    "session_unavailable",
				"message": "Automatic session setup is not enabled on this backend.",
			},
		})
		return
	}

	clientIP := r.RemoteAddr
	if host, _, splitErr := net.SplitHostPort(r.RemoteAddr); splitErr == nil && host != "" {
		clientIP = host
	}
	if allowed, retryAfter := allowRequest("session:"+clientIP, 10, time.Hour); !allowed {
		w.Header().Set("Retry-After", fallbackStringInt(retryAfter, 1))
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error": map[string]string{
				"code":    "session_rate_limited",
				"message": "Too many session setup attempts. Please wait and try again.",
			},
		})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		InstallationID string `json:"installationId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "bad_json", "message": "Invalid session request."},
		})
		return
	}
	request.InstallationID = strings.TrimSpace(request.InstallationID)
	if request.InstallationID == "" {
		request.InstallationID, err = randomInstallationID()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{
				"error": map[string]string{"code": "session_error", "message": "Could not create a session."},
			})
			return
		}
	}
	if !validInstallationID(request.InstallationID) {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]string{"code": "bad_installation_id", "message": "Invalid installation identifier."},
		})
		return
	}

	now := time.Now().UTC()
	claims := deviceClaims{
		InstallationID: request.InstallationID,
		IssuedAt:       now.Unix(),
		ExpiresAt:      now.Add(deviceTokenTTL).Unix(),
	}
	token, err := signDeviceToken(claims, key)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"error": map[string]string{"code": "session_error", "message": "Could not create a session."},
		})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"token":          token,
		"installationId": request.InstallationID,
		"expiresAt":      time.Unix(claims.ExpiresAt, 0).UTC().Format(time.RFC3339),
	})
}

func authorized(r *http.Request) bool {
	if !sessionProvisioningEnabled() && strings.TrimSpace(os.Getenv("SENSEI_DEV_TOKEN")) == "" {
		return true
	}
	_, ok := authPrincipal(r)
	return ok
}

func authPrincipal(r *http.Request) (string, bool) {
	header := r.Header.Get("Authorization")
	provided := strings.TrimPrefix(header, "Bearer ")
	if provided == header || provided == "" {
		return "", false
	}
	if expected := os.Getenv("SENSEI_DEV_TOKEN"); expected != "" &&
		subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1 {
		return "developer", true
	}
	if !sessionProvisioningEnabled() {
		return "", false
	}
	claims, err := verifyDeviceToken(provided)
	if err != nil {
		return "", false
	}
	return "device:" + claims.InstallationID, true
}

func signDeviceToken(claims deviceClaims, key []byte) (string, error) {
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	encoded := base64.RawURLEncoding.EncodeToString(payload)
	signed := deviceTokenVersion + "." + encoded
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(signed))
	signature := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return signed + "." + signature, nil
}

func verifyDeviceToken(token string) (deviceClaims, error) {
	var claims deviceClaims
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != deviceTokenVersion {
		return claims, errors.New("invalid token")
	}
	key, err := deviceSigningKey()
	if err != nil {
		return claims, err
	}
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(parts[0] + "." + parts[1]))
	expected := mac.Sum(nil)
	provided, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || !hmac.Equal(provided, expected) {
		return claims, errors.New("invalid signature")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(payload, &claims) != nil {
		return claims, errors.New("invalid claims")
	}
	if !validInstallationID(claims.InstallationID) || claims.ExpiresAt <= time.Now().Unix() {
		return claims, errors.New("expired or invalid claims")
	}
	return claims, nil
}

func deviceSigningKey() ([]byte, error) {
	key := []byte(strings.TrimSpace(os.Getenv("SENSEI_TOKEN_SIGNING_KEY")))
	if len(key) < 32 {
		return nil, errors.New("SENSEI_TOKEN_SIGNING_KEY must contain at least 32 characters")
	}
	return key, nil
}

func validInstallationID(value string) bool {
	if len(value) < 8 || len(value) > maxInstallationID {
		return false
	}
	for _, char := range value {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '_' {
			continue
		}
		return false
	}
	return true
}

func randomInstallationID() (string, error) {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return hex.EncodeToString(buffer), nil
}

func fallbackStringInt(value, fallback int) string {
	if value < 1 {
		value = fallback
	}
	return strconv.Itoa(value)
}
