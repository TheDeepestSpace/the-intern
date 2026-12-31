package githubauth

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

func testKeyPEM(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}))
	return key, pemStr
}

func TestParsePrivateKeyForms(t *testing.T) {
	key, pemStr := testKeyPEM(t)

	got, err := ParsePrivateKey(pemStr)
	if err != nil || got.N.Cmp(key.N) != 0 {
		t.Fatalf("PKCS#1 PEM: %v", err)
	}

	// Base64-wrapped PEM (how the secret is often stored).
	got, err = ParsePrivateKey(base64.StdEncoding.EncodeToString([]byte(pemStr)))
	if err != nil || got.N.Cmp(key.N) != 0 {
		t.Fatalf("base64 PEM: %v", err)
	}

	// PKCS#8.
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8 := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	got, err = ParsePrivateKey(pkcs8)
	if err != nil || got.N.Cmp(key.N) != 0 {
		t.Fatalf("PKCS#8 PEM: %v", err)
	}

	if _, err := ParsePrivateKey("garbage"); err == nil {
		t.Fatal("garbage key must be rejected")
	}
}

func TestAppJWTSignature(t *testing.T) {
	key, _ := testKeyPEM(t)
	ts := &TokenSource{AppID: "123", PrivateKey: key}
	jwt, err := ts.AppJWT(time.Unix(1_700_000_000, 0))
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt has %d parts", len(parts))
	}
	payloadRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Iat int64  `json:"iat"`
		Exp int64  `json:"exp"`
		Iss string `json:"iss"`
	}
	if err := json.Unmarshal(payloadRaw, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Iss != "123" || payload.Exp-payload.Iat != 660 {
		t.Fatalf("payload %+v", payload)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, digest[:], sig); err != nil {
		t.Fatalf("RS256 signature does not verify: %v", err)
	}
}

func TestScopeDefaultDeny(t *testing.T) {
	key, _ := testKeyPEM(t)
	ts := &TokenSource{AppID: "1", PrivateKey: key}
	if _, err := ts.Token(context.Background()); err == nil || !strings.Contains(err.Error(), "default-deny") {
		t.Fatalf("empty access must refuse to mint, got %v", err)
	}

	ts.Access = []runconfig.AccessEntry{
		{Repo: "a/x", Scope: "read"},
		{Repo: "b/y", Scope: "read"},
	}
	if _, _, _, err := ts.scope(); err == nil || !strings.Contains(err.Error(), "owners") {
		t.Fatalf("mixed owners must refuse, got %v", err)
	}
}

func TestTokenMintLookupAndRenewal(t *testing.T) {
	key, _ := testKeyPEM(t)
	mints := 0
	expiry := time.Now().Add(time.Hour)
	var mintBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			t.Errorf("missing bearer JWT")
		}
		switch r.URL.Path {
		case "/repos/owner/repo/installation":
			json.NewEncoder(w).Encode(map[string]any{"id": 42})
		case "/app/installations/42/access_tokens":
			mints++
			json.NewDecoder(r.Body).Decode(&mintBody)
			json.NewEncoder(w).Encode(map[string]any{"token": "ghs_test", "expires_at": expiry.Format(time.RFC3339)})
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	ts := &TokenSource{
		AppID:      "7",
		PrivateKey: key,
		Access:     []runconfig.AccessEntry{{Repo: "owner/repo", Scope: "read"}},
		APIBase:    srv.URL,
	}
	tok, err := ts.Token(context.Background())
	if err != nil || tok != "ghs_test" {
		t.Fatalf("token %q err %v", tok, err)
	}
	// Installation id was looked up from the access list.
	if ts.InstallationID != "42" {
		t.Fatalf("installation id %q", ts.InstallationID)
	}
	// Read-only access derives the read permission set and scopes repositories.
	repos, _ := mintBody["repositories"].([]any)
	if len(repos) != 1 || repos[0] != "repo" {
		t.Fatalf("repositories %v", mintBody["repositories"])
	}
	perms, _ := mintBody["permissions"].(map[string]any)
	if perms["contents"] != "read" || perms["issues"] != "write" {
		t.Fatalf("permissions %v", perms)
	}

	// A fresh token is cached, not re-minted.
	if _, err := ts.Token(context.Background()); err != nil || mints != 1 {
		t.Fatalf("cached token should not re-mint (mints=%d, err=%v)", mints, err)
	}

	// Within the renewal window it is minted anew.
	ts.mu.Lock()
	ts.expiresAt = time.Now().Add(time.Minute)
	ts.mu.Unlock()
	if _, err := ts.Token(context.Background()); err != nil || mints != 2 {
		t.Fatalf("expiring token must renew (mints=%d, err=%v)", mints, err)
	}
}

func TestTokenAllReposOmitsRepositories(t *testing.T) {
	key, _ := testKeyPEM(t)
	var mintBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/app/installations/9/access_tokens" {
			w.WriteHeader(404)
			return
		}
		json.NewDecoder(r.Body).Decode(&mintBody)
		json.NewEncoder(w).Encode(map[string]any{"token": "ghs_all", "expires_at": time.Now().Add(time.Hour).Format(time.RFC3339)})
	}))
	defer srv.Close()

	ts := &TokenSource{
		AppID:          "7",
		PrivateKey:     key,
		InstallationID: "9",
		Access:         []runconfig.AccessEntry{{Repo: "*", Scope: "read/write"}},
		APIBase:        srv.URL,
	}
	if _, err := ts.Token(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, has := mintBody["repositories"]; has {
		t.Fatalf("wide grant must not send repositories: %v", mintBody)
	}
	if _, has := mintBody["permissions"]; has {
		t.Fatalf("read/write grant must not downgrade permissions: %v", mintBody)
	}
}
