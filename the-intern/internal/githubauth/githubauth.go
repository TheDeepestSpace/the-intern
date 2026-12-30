// Package githubauth mints and renews GitHub App installation tokens from
// environment-provided credentials (APP_ID + APP_PRIVATE_KEY), the Go port of
// scripts/mint-installation-token.js's core.
//
// Privilege separation is preserved by construction: only the supervisor
// process ever sees the signing key; the agent/worker is handed the minted,
// scoped, short-lived installation token.
package githubauth

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

// allRepos is the agentic.yaml access name meaning every repo the
// installation covers.
const allRepos = "*"

// readScopePermissions mirrors READ_SCOPE_PERMISSIONS in
// mint-installation-token.js: a read-scoped token may not push but can still
// report back through issues and PR comments.
var readScopePermissions = map[string]string{
	"contents": "read", "metadata": "read", "issues": "write", "pull_requests": "write",
}

var repoRe = regexp.MustCompile(`^[\w.-]+/[\w.-]+$`)

// TokenSource mints installation tokens and renews them before expiry.
type TokenSource struct {
	AppID          string
	PrivateKey     *rsa.PrivateKey
	InstallationID string                  // optional: looked up from Access when empty
	Access         []runconfig.AccessEntry // default-deny: empty refuses to mint
	Permissions    map[string]string       // optional explicit override of the derived set
	APIBase        string                  // default https://api.github.com
	HTTPClient     *http.Client

	// RenewWithin is how close to expiry a cached token may get before
	// Token() mints a fresh one (default 10m; installation tokens last 1h).
	RenewWithin time.Duration

	mu        sync.Mutex
	token     string
	expiresAt time.Time
}

// ParsePrivateKey accepts the APP_PRIVATE_KEY forms the JS flow accepts: a
// PEM (PKCS#1 or PKCS#8), or the same base64-encoded.
func ParsePrivateKey(raw string) (*rsa.PrivateKey, error) {
	key := strings.TrimSpace(raw)
	if key == "" {
		return nil, fmt.Errorf("empty private key")
	}
	if !strings.Contains(key, "-----BEGIN") {
		decoded, err := base64.StdEncoding.DecodeString(key)
		if err != nil {
			return nil, fmt.Errorf("private key is neither PEM nor base64-encoded PEM: %w", err)
		}
		key = string(decoded)
	}
	block, _ := pem.Decode([]byte(key))
	if block == nil {
		return nil, fmt.Errorf("no PEM block in private key")
	}
	if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return k, nil
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("private key is neither PKCS#1 nor PKCS#8: %w", err)
	}
	rsaKey, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("private key is not RSA (GitHub App keys are RS256)")
	}
	return rsaKey, nil
}

func base64url(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

// AppJWT signs the 10-minute RS256 app JWT (iat 60s in the past for clock
// skew, like mintAppJwt in the JS).
func (ts *TokenSource) AppJWT(now time.Time) (string, error) {
	header := base64url([]byte(`{"alg":"RS256","typ":"JWT"}`))
	payload, err := json.Marshal(map[string]any{
		"iat": now.Unix() - 60,
		"exp": now.Unix() + 600,
		"iss": ts.AppID,
	})
	if err != nil {
		return "", err
	}
	signing := header + "." + base64url(payload)
	digest := sha256.Sum256([]byte(signing))
	sig, err := rsa.SignPKCS1v15(rand.Reader, ts.PrivateKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign app JWT: %w", err)
	}
	return signing + "." + base64url(sig), nil
}

// scope derives the access-token request body from the access list, the Go
// port of scopeFromAccess: default-deny (empty list refuses), one owner per
// token, `*` meaning the whole installation, read-only lists downgraded to
// the read permission set unless explicit Permissions are given.
func (ts *TokenSource) scope() (repositories []string, permissions map[string]string, lookupRepo string, err error) {
	if len(ts.Access) == 0 {
		return nil, nil, "", fmt.Errorf("access list is empty: default-deny, refusing to mint a token")
	}
	readOnly := true
	all := false
	owners := map[string]bool{}
	for _, a := range ts.Access {
		if a.Scope != "read" && a.Scope != "read/write" {
			return nil, nil, "", fmt.Errorf("access entry for %q has invalid scope %q", a.Repo, a.Scope)
		}
		if a.Scope != "read" {
			readOnly = false
		}
		if a.Repo == allRepos {
			all = true
			continue
		}
		if !repoRe.MatchString(a.Repo) {
			return nil, nil, "", fmt.Errorf("access repo %q is not owner/repo", a.Repo)
		}
		owner, name, _ := strings.Cut(a.Repo, "/")
		owners[strings.ToLower(owner)] = true
		if lookupRepo == "" {
			lookupRepo = a.Repo
		}
		dup := false
		for _, r := range repositories {
			if r == name {
				dup = true
			}
		}
		if !dup {
			repositories = append(repositories, name)
		}
	}
	if len(owners) > 1 {
		return nil, nil, "", fmt.Errorf("access spans several owners; one installation token covers one owner")
	}
	permissions = ts.Permissions
	if permissions == nil && readOnly {
		permissions = readScopePermissions
	}
	if all {
		return nil, permissions, lookupRepo, nil
	}
	return repositories, permissions, lookupRepo, nil
}

func (ts *TokenSource) apiBase() string {
	if ts.APIBase != "" {
		return strings.TrimRight(ts.APIBase, "/")
	}
	return "https://api.github.com"
}

func (ts *TokenSource) client() *http.Client {
	if ts.HTTPClient != nil {
		return ts.HTTPClient
	}
	return &http.Client{Timeout: 30 * time.Second}
}

func (ts *TokenSource) apiJSON(ctx context.Context, method, url, jwt string, body any, out any) error {
	var reqBody io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reqBody = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, reqBody)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+jwt)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "the-intern")
	res, err := ts.client().Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("%s %s: %d: %s", method, url, res.StatusCode, strings.TrimSpace(string(raw)))
	}
	return json.Unmarshal(raw, out)
}

// Token returns a valid installation token, minting or renewing as needed.
func (ts *TokenSource) Token(ctx context.Context) (string, error) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	renewWithin := ts.RenewWithin
	if renewWithin == 0 {
		renewWithin = 10 * time.Minute
	}
	if ts.token != "" && time.Until(ts.expiresAt) > renewWithin {
		return ts.token, nil
	}

	if ts.AppID == "" {
		return "", fmt.Errorf("missing app id")
	}
	if ts.PrivateKey == nil {
		return "", fmt.Errorf("missing private key")
	}
	repositories, permissions, lookupRepo, err := ts.scope()
	if err != nil {
		return "", err
	}
	jwt, err := ts.AppJWT(time.Now())
	if err != nil {
		return "", err
	}

	installationID := ts.InstallationID
	if installationID == "" {
		if lookupRepo == "" {
			return "", fmt.Errorf("installation id unknown and access names no concrete repo to look it up from")
		}
		var inst struct {
			ID int64 `json:"id"`
		}
		if err := ts.apiJSON(ctx, "GET", ts.apiBase()+"/repos/"+lookupRepo+"/installation", jwt, nil, &inst); err != nil {
			return "", fmt.Errorf("look up installation for %s: %w", lookupRepo, err)
		}
		installationID = fmt.Sprint(inst.ID)
		ts.InstallationID = installationID
	}

	body := map[string]any{}
	if len(repositories) > 0 {
		body["repositories"] = repositories
	}
	if len(permissions) > 0 {
		body["permissions"] = permissions
	}
	var tok struct {
		Token     string    `json:"token"`
		ExpiresAt time.Time `json:"expires_at"`
	}
	if err := ts.apiJSON(ctx, "POST", ts.apiBase()+"/app/installations/"+installationID+"/access_tokens", jwt, body, &tok); err != nil {
		return "", fmt.Errorf("mint installation token: %w", err)
	}
	if tok.Token == "" {
		return "", fmt.Errorf("mint installation token: empty token in response")
	}
	ts.token = tok.Token
	ts.expiresAt = tok.ExpiresAt
	return ts.token, nil
}
