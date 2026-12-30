// Package session implements `the-intern session`: a persistent, transport-
// independent session speaking the NDJSON protocol in internal/protocol.
//
// One session = one backend conversation (the same Codex thread / Claude
// conversation resumed every turn), one working directory, one memory. The
// GitHub Actions one-shot path (internal/runner) is untouched; see issue
// #377's duplication-over-extraction decision.
package session

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/backend"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/githubauth"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/memory"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/protocol"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
)

// privilegedEnv must never reach the backend process (same list as the
// one-shot runner).
var privilegedEnv = []string{"APP_PRIVATE_KEY", "APP_ID", "WEBHOOK_SECRET", "DATA_REPO_PAT"}

// sessionNote is the transport-neutral system note: answers come back through
// the protocol, not Telegram.
const sessionNote = "You are running inside a persistent the-intern session. " +
	"Each turn's final message is delivered directly to the client through the session protocol; " +
	"do not try to deliver answers through Telegram or any other side channel unless the instructions explicitly say so. " +
	"The conversation and working directory persist across turns."

// GitHubConfig turns on self-hosted GitHub App auth: the supervisor mints and
// renews installation tokens from env credentials (APP_ID, APP_PRIVATE_KEY,
// optional APP_INSTALLATION_ID) and hands only the scoped token to the
// backend process.
type GitHubConfig struct {
	Access         []runconfig.AccessEntry `json:"access"`
	InstallationID string                  `json:"installation_id,omitempty"`
	Permissions    map[string]string       `json:"permissions,omitempty"`
	APIBase        string                  `json:"api_base,omitempty"` // tests / GHES
}

// Config is the session's single configuration input (from --config or the
// initialize request).
type Config struct {
	Name               string               `json:"name,omitempty"`
	Backend            string               `json:"backend"`
	Model              string               `json:"model,omitempty"`
	Effort             string               `json:"effort,omitempty"`
	TurnTimeoutSeconds int                  `json:"turn_timeout_seconds"`
	Instructions       string               `json:"instructions,omitempty"`
	InstructionsFile   string               `json:"instructions_file,omitempty"`
	PromptAppend       []string             `json:"prompt_append,omitempty"`
	Workdir            string               `json:"workdir,omitempty"`
	Memory             runconfig.MemorySpec `json:"memory"`
	Worker             runconfig.Worker     `json:"worker,omitempty"`
	StateDir           string               `json:"state_dir,omitempty"`
	GitHub             *GitHubConfig        `json:"github,omitempty"`
	Checkpoint         string               `json:"checkpoint,omitempty"` // turn (default) | shutdown
}

// LoadConfig parses and validates a session config, rejecting unknown fields.
func LoadConfig(raw []byte) (Config, error) {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	var cfg Config
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("invalid session config: %w", err)
	}
	if cfg.Name == "" {
		cfg.Name = "session"
	}
	okBackend := false
	for _, b := range runconfig.Backends {
		if cfg.Backend == b {
			okBackend = true
		}
	}
	if !okBackend {
		return Config{}, fmt.Errorf("invalid backend %q (want %s)", cfg.Backend, strings.Join(runconfig.Backends, "|"))
	}
	if cfg.TurnTimeoutSeconds <= 0 {
		return Config{}, fmt.Errorf("session config needs turn_timeout_seconds > 0 (timeouts come from config)")
	}
	switch cfg.Checkpoint {
	case "":
		cfg.Checkpoint = "turn"
	case "turn", "shutdown":
	default:
		return Config{}, fmt.Errorf("checkpoint must be \"turn\" or \"shutdown\", got %q", cfg.Checkpoint)
	}
	if cfg.Memory.Kind == "" {
		cfg.Memory.Kind = "none"
	}
	return cfg, nil
}

// Session is one initialized session.
type Session struct {
	cfg     Config
	out     *protocol.Writer
	mem     memory.Memory
	conv    *backend.Conversation
	tokens  *githubauth.TokenSource
	workdir string
	turn    int
	version string
}

// New validates the environment against the config, opens memory (loading
// existing state), prepares credential storage and GitHub auth, and emits the
// ready event. It does not start any backend process yet.
func New(cfg Config, out *protocol.Writer, requestID, version string) (*Session, error) {
	// Supervisor rule: holding the signing key requires an unprivileged
	// worker for the backend (same invariant as the one-shot runner).
	if os.Getenv("APP_PRIVATE_KEY") != "" && cfg.Worker.User == "" {
		return nil, fmt.Errorf("APP_PRIVATE_KEY is present but no worker.user is configured: " +
			"the supervisor may not share a uid with backend-executed code")
	}

	// Preflight (see preflight.go): the backend executable, the worker
	// identity, the auth configuration and the workspace permissions are all
	// vetted here so a broken deployment fails its initialize, never its
	// first turn.
	if err := validateBackendBinary(cfg.Backend); err != nil {
		return nil, err
	}
	worker, err := validateWorker(cfg.Worker.User)
	if err != nil {
		return nil, err
	}

	s := &Session{cfg: cfg, out: out, version: version}

	if cfg.GitHub != nil {
		ts, err := tokenSourceFromEnv(cfg.GitHub)
		if err != nil {
			return nil, err
		}
		// Mint once now so a misconfiguration fails initialization, not the
		// first turn.
		if _, err := ts.Token(context.Background()); err != nil {
			return nil, fmt.Errorf("github auth: %w", err)
		}
		s.tokens = ts
	}

	if cfg.StateDir != "" {
		if err := prepareStateDir(cfg.StateDir, cfg.Worker.User); err != nil {
			return nil, err
		}
	}

	// With a root supervisor, Persist hands the workspace back to the worker
	// after every checkpoint and distrusts its .git/config (issue #427).
	workerUser := ""
	if worker != nil {
		workerUser = cfg.Worker.User
	}
	mem, err := memory.OpenForWorker(cfg.Memory, workerUser)
	if err != nil {
		return nil, fmt.Errorf("open memory: %w", err)
	}
	s.mem = mem

	s.workdir = cfg.Workdir
	if s.workdir == "" {
		s.workdir = mem.Dir()
	}
	if s.workdir == "" {
		s.workdir = "."
	}

	// A root supervisor hands the memory workspace to the worker (the agent
	// writes convo.md and its workspace files as the worker), then verifies
	// every path the worker must be able to write.
	if worker != nil && os.Getuid() == 0 && mem.Dir() != "" {
		if err := backend.ChownTreeToWorker(mem.Dir(), cfg.Worker.User); err != nil {
			return nil, err
		}
	}
	if err := validateWorkspace(cfg, s.workdir, mem.Dir(), worker); err != nil {
		return nil, err
	}

	s.conv = &backend.Conversation{
		Backend:    cfg.Backend,
		Model:      cfg.Model,
		Workdir:    s.workdir,
		WorkerUser: cfg.Worker.User,
		SystemNote: sessionNote,
		EnvFn:      s.workerEnv,
	}

	out.Emit(protocol.Event{
		Event:     protocol.EventReady,
		ID:        requestID,
		Protocol:  protocol.Version,
		Backend:   cfg.Backend,
		Model:     cfg.Model,
		MemoryKey: mem.Key(),
		Workdir:   s.workdir,
		Version:   version,
	})
	return s, nil
}

// tokenSourceFromEnv builds the token source from environment-provided
// credentials, failing closed when they are missing.
func tokenSourceFromEnv(gh *GitHubConfig) (*githubauth.TokenSource, error) {
	appID := os.Getenv("APP_ID")
	rawKey := os.Getenv("APP_PRIVATE_KEY")
	if appID == "" || rawKey == "" {
		return nil, fmt.Errorf("github auth configured but APP_ID/APP_PRIVATE_KEY are not in the environment")
	}
	key, err := githubauth.ParsePrivateKey(rawKey)
	if err != nil {
		return nil, fmt.Errorf("APP_PRIVATE_KEY: %w", err)
	}
	installationID := gh.InstallationID
	if installationID == "" {
		installationID = os.Getenv("APP_INSTALLATION_ID")
	}
	return &githubauth.TokenSource{
		AppID:          appID,
		PrivateKey:     key,
		InstallationID: installationID,
		Access:         gh.Access,
		Permissions:    gh.Permissions,
		APIBase:        gh.APIBase,
	}, nil
}

// prepareStateDir lays out the persistent credential storage: one
// subdirectory per backend CLI, private, owned by the worker when one is
// configured (the CLIs run as the worker and must be able to write their
// token refreshes back).
func prepareStateDir(dir, workerUser string) error {
	for _, sub := range []string{"claude", "codex"} {
		p := filepath.Join(dir, sub)
		if err := os.MkdirAll(p, 0o700); err != nil {
			return fmt.Errorf("state dir: %w", err)
		}
		if workerUser != "" && os.Getuid() == 0 {
			if err := backend.ChownTreeToWorker(p, workerUser); err != nil {
				return err
			}
		}
	}
	return nil
}

// workerEnv builds the backend process env for the current turn: the
// coordinator env minus everything privileged, plus the freshly renewed
// scoped token and the persistent credential paths.
//
// With managed GitHub auth enabled the inherited GH_TOKEN/GITHUB_TOKEN are
// always stripped, and a renewal failure fails the turn (fail closed) —
// the backend never runs on ambient or stale credentials.
func (s *Session) workerEnv() ([]string, error) {
	deny := map[string]bool{}
	for _, k := range privilegedEnv {
		deny[k] = true
	}
	for _, k := range s.cfg.Worker.StripEnv {
		deny[k] = true
	}
	if s.cfg.GitHub != nil {
		deny["GH_TOKEN"] = true
		deny["GITHUB_TOKEN"] = true
	}
	override := map[string]string{}
	if s.tokens != nil {
		tok, err := s.tokens.Token(context.Background())
		if err != nil {
			return nil, fmt.Errorf("github installation token renewal failed; failing closed instead of falling back to inherited credentials: %w", err)
		}
		override["GH_TOKEN"] = tok
		override["GITHUB_TOKEN"] = tok
	}
	if s.cfg.StateDir != "" {
		override["CLAUDE_CONFIG_DIR"] = filepath.Join(s.cfg.StateDir, "claude")
		override["CODEX_HOME"] = filepath.Join(s.cfg.StateDir, "codex")
	}
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if _, overridden := override[name]; !deny[name] && !overridden {
			env = append(env, kv)
		}
	}
	for k, v := range override {
		env = append(env, k+"="+v)
	}
	return env, nil
}

// firstTurnPrompt assembles instructions + memory context + the message for
// the conversation's opening turn (later turns ride the resumed backend
// conversation and send the message alone).
func (s *Session) firstTurnPrompt(message string) (string, error) {
	instructions := s.cfg.Instructions
	if s.cfg.InstructionsFile != "" {
		raw, err := os.ReadFile(s.cfg.InstructionsFile)
		if err != nil {
			return "", fmt.Errorf("instructions file: %w", err)
		}
		instructions = string(raw)
	}
	for _, snippet := range s.cfg.PromptAppend {
		instructions += "\n\n" + snippet
	}
	convo, err := s.mem.Context()
	if err != nil {
		return "", fmt.Errorf("memory context: %w", err)
	}
	var b strings.Builder
	if strings.TrimSpace(instructions) != "" {
		b.WriteString(instructions)
		b.WriteString("\n\n")
	}
	if strings.TrimSpace(convo) != "" {
		memFile := s.cfg.Memory.File
		if memFile == "" {
			memFile = "memory"
		}
		fmt.Fprintf(&b, "Prior conversation memory (from %s):\n%s\n\n", memFile, convo)
	}
	b.WriteString("New message:\n")
	b.WriteString(message)
	return b.String(), nil
}

// Turn runs one turn. ctx cancellation is an interruption; the configured
// turn timeout is layered on top.
//
// The terminal event (answer, interrupted, or a turn-scoped error) is always
// the turn's last event — the per-turn checkpoint runs and is reported before
// it — and onTerminal fires just before it is emitted. A client may therefore
// send its next turn the moment it reads the terminal event.
func (s *Session) Turn(ctx context.Context, requestID, message string, onTerminal func()) {
	s.turn++
	turn := s.turn
	s.out.Emit(protocol.Event{Event: protocol.EventTurnStarted, ID: requestID, Turn: turn})

	terminal := func(ev protocol.Event) {
		if onTerminal != nil {
			onTerminal()
		}
		s.out.Emit(ev)
	}

	prompt := message
	if s.conv.ResumeID() == "" {
		p, err := s.firstTurnPrompt(message)
		if err != nil {
			terminal(protocol.Event{Event: protocol.EventError, ID: requestID, Turn: turn, Message: err.Error()})
			return
		}
		prompt = p
		if turn > 1 {
			s.progress(requestID, turn, "conversation_restarted", nil)
		}
	}

	turnCtx, cancel := context.WithTimeout(ctx, time.Duration(s.cfg.TurnTimeoutSeconds)*time.Second)
	defer cancel()

	s.progress(requestID, turn, "backend_started", nil)
	started := time.Now()
	res := s.conv.Run(turnCtx, prompt, func(raw json.RawMessage) {
		s.progress(requestID, turn, "backend_event", raw)
	})

	s.checkpoint(turn, false)

	if ctx.Err() == context.Canceled {
		terminal(protocol.Event{Event: protocol.EventInterrupted, ID: requestID, Turn: turn})
		return
	}

	terminal(protocol.Event{
		Event:      protocol.EventAnswer,
		ID:         requestID,
		Turn:       turn,
		Result:     res.Result,
		IsError:    protocol.Bool(res.IsError),
		Failure:    res.Failure,
		DurationMS: time.Since(started).Milliseconds(),
	})
}

func (s *Session) progress(requestID string, turn int, stage string, data json.RawMessage) {
	s.out.Emit(protocol.Event{Event: protocol.EventProgress, ID: requestID, Turn: turn, Stage: stage, Data: data})
}

// checkpoint persists memory. Per-turn checkpoints honor the config; the
// final one (force) always runs so a shutdown never strands state.
func (s *Session) checkpoint(turn int, force bool) {
	if s.cfg.Checkpoint != "turn" && !force {
		return
	}
	msg := fmt.Sprintf("%s: session checkpoint %s", s.cfg.Name, time.Now().UTC().Format(time.RFC3339))
	err := s.mem.Persist(msg)
	ev := protocol.Event{Event: protocol.EventCheckpoint, Turn: turn, OK: protocol.Bool(err == nil)}
	if err != nil {
		ev.Message = err.Error()
		// Not just a protocol event: the supervisor's log must show it too.
		fmt.Fprintf(os.Stderr, "warning: memory checkpoint failed (turn %d): %v\n", turn, err)
	}
	s.out.Emit(ev)
}

// FinalCheckpoint persists memory regardless of checkpoint mode (graceful
// shutdown and interruption paths).
func (s *Session) FinalCheckpoint() bool {
	msg := fmt.Sprintf("%s: session checkpoint %s", s.cfg.Name, time.Now().UTC().Format(time.RFC3339))
	err := s.mem.Persist(msg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "warning: final memory checkpoint failed: %v\n", err)
	}
	return err == nil
}
