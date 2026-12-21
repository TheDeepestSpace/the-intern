// Package runconfig resolves a trigger event plus an agent definition into
// the single RunConfig struct that `the-intern run` takes as input.
//
// Default-deny by construction: the resolved scope/permissions are copied
// verbatim from the agent definition handed in; an absent access list resolves
// to an empty one, never to the wide installation grant.
package runconfig

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/trigger"
)

// Backends the coordinator knows how to invoke (BACKEND_KEYWORDS in
// scripts/lib/agentic.js).
var Backends = []string{"claude", "codex", "agy"}

// AccessEntry is one repo grant. Scope is `read` or `read/write`; Repo may be
// `owner/repo` or the literal `*` only when the agent definition itself says
// so (the telegram agent's deliberate wide grant).
type AccessEntry struct {
	Repo  string `json:"repo"`
	Scope string `json:"scope"`
}

// PromptSource names where the instruction prompt comes from. SHA records the
// resolved commit of the prompt repo (filled by whoever fetched it);
// LocalPath is where `run` reads the fetched content from.
type PromptSource struct {
	Repo      string `json:"repo,omitempty"`
	Path      string `json:"path,omitempty"`
	Ref       string `json:"ref,omitempty"`
	SHA       string `json:"sha,omitempty"`
	LocalPath string `json:"local_path,omitempty"`
}

// MemorySpec selects the keyed memory implementation for the run.
// Kind: chat | issue | none. For chat, the convo.md impl needs the git
// coordinates; Dir is the workspace checkout. Adopt means the dir may already
// exist and must never be deleted on close.
type MemorySpec struct {
	Kind   string `json:"kind"`
	Key    string `json:"key,omitempty"`
	Dir    string `json:"dir,omitempty"`
	File   string `json:"file,omitempty"`
	Remote string `json:"remote,omitempty"`
	Branch string `json:"branch,omitempty"`
	Adopt  bool   `json:"adopt,omitempty"`
}

// Callback is where replies go. Type: telegram (v1) — chat id and the message
// to reply to.
type Callback struct {
	Type             string `json:"type"`
	ChatID           string `json:"chat_id,omitempty"`
	ReplyToMessageID string `json:"reply_to_message_id,omitempty"`
}

// Worker configures privilege separation for the agent step. If the
// coordinator process ever holds privileged credentials (APP_PRIVATE_KEY), it
// must act as supervisor: the agent runs as `User` (unprivileged) and only
// ever sees the minted scoped token. StripEnv names env vars that must never
// reach the agent process (a built-in denylist always applies on top).
type Worker struct {
	User     string   `json:"user,omitempty"`
	StripEnv []string `json:"strip_env,omitempty"`
}

// RunConfig is the single input to `the-intern run`.
type RunConfig struct {
	Agent          string        `json:"agent"`
	Backend        string        `json:"backend"`
	Model          string        `json:"model"`
	Effort         string        `json:"effort"`
	TimeoutSeconds int           `json:"timeout_seconds"`
	Access         []AccessEntry `json:"access"`
	Prompt         PromptSource  `json:"prompt"`
	PromptText     string        `json:"prompt_text,omitempty"`
	PromptAppend   []string      `json:"prompt_append,omitempty"`
	StyleFile      string        `json:"style_file,omitempty"`
	Memory         MemorySpec    `json:"memory"`
	Callback       Callback      `json:"callback"`
	Request        string        `json:"request"`
	Worker         Worker        `json:"worker,omitempty"`
	SentSentinel   string        `json:"sent_sentinel,omitempty"`
}

// AgentDef is the agent definition handed to resolve (the duplicated subset of
// an agentic.yaml agent entry, as JSON). Backend/Model/Effort accept either a
// literal or the `$trigger.telegram.param.<name> | <fallback>` form.
type AgentDef struct {
	Agent        string            `json:"agent"`
	Params       map[string]string `json:"params"`
	Backend      string            `json:"backend"`
	Model        string            `json:"model"`
	Effort       string            `json:"effort"`
	Timeout      string            `json:"timeout"`
	Access       []AccessEntry     `json:"access"`
	Prompt       string            `json:"prompt,omitempty"`
	PromptFile   *PromptSource     `json:"prompt_file,omitempty"`
	PromptAppend []string          `json:"prompt_append,omitempty"`
	StyleFile    string            `json:"style_file,omitempty"`
	Memory       MemorySpec        `json:"memory"`
	Worker       Worker            `json:"worker,omitempty"`
}

var (
	paramRefRe = regexp.MustCompile(`^\$trigger\.telegram\.param\.([a-z_]\w*)$`)
	durationRe = regexp.MustCompile(`^(\d+)(s|m|h|d)$`)
)

// ParseDuration mirrors parseDuration in scripts/lib/agentic.js.
func ParseDuration(v string) (int, error) {
	m := durationRe.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return 0, fmt.Errorf("invalid duration %q (want <n>s|m|h|d)", v)
	}
	n := 0
	fmt.Sscanf(m[1], "%d", &n)
	switch m[2] {
	case "s":
		return n, nil
	case "m":
		return n * 60, nil
	case "h":
		return n * 3600, nil
	default:
		return n * 86400, nil
	}
}

// evalExpr resolves `$trigger.telegram.param.<name> | <fallback>` (or a
// literal) against the parsed params. An empty resolution falls through the
// `|` chain, like the agentic.yaml resolver.
func evalExpr(expr string, params map[string]string) string {
	for _, part := range strings.Split(expr, "|") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if m := paramRefRe.FindStringSubmatch(part); m != nil {
			if v, ok := params[strings.ToLower(m[1])]; ok && v != "" {
				return v
			}
			continue
		}
		return part
	}
	return ""
}

// Resolve builds the RunConfig for a parsed telegram trigger. Fail closed:
// anything malformed (unknown backend, bad model/effort shape, missing or
// invalid timeout, chat memory without a chat id) is an error — nothing runs.
func Resolve(def AgentDef, p trigger.Parsed) (RunConfig, error) {
	if def.Agent == "" {
		return RunConfig{}, fmt.Errorf("agent definition needs a name")
	}

	// Backend is normalized to lowercase and validated against the known
	// keywords — fail closed on a typo instead of silently running the claude
	// path like the workflow's string comparison would (intentional
	// difference, see README).
	backend := strings.ToLower(evalExpr(def.Backend, p.Params))
	if backend == "" {
		backend = "claude"
	}
	ok := false
	for _, b := range Backends {
		if backend == b {
			ok = true
			break
		}
	}
	if !ok {
		return RunConfig{}, fmt.Errorf("invalid backend %q (want %s)", backend, strings.Join(Backends, "|"))
	}

	// Model/effort pass through unvalidated, exactly like resolve-agent.js:
	// the runner's CLI-flag allowlist (scripts/build-model-flag.js semantics)
	// is what keeps a weird value away from the invocation.
	model := evalExpr(def.Model, p.Params)
	if model == "" {
		model = "default"
	}
	effort := evalExpr(def.Effort, p.Params)
	if effort == "" {
		effort = "default"
	}

	if def.Timeout == "" {
		return RunConfig{}, fmt.Errorf("agent definition needs a timeout (no hardcoded default)")
	}
	timeout, err := ParseDuration(def.Timeout)
	if err != nil {
		return RunConfig{}, err
	}
	if timeout <= 0 {
		return RunConfig{}, fmt.Errorf("agent definition timeout must be positive, got %q", def.Timeout)
	}

	// Default-deny: whatever the definition grants, and nothing else. nil in,
	// empty out — the wide grant only ever appears if the definition spells
	// out `*` itself.
	access := make([]AccessEntry, 0, len(def.Access))
	for _, a := range def.Access {
		if a.Repo == "" {
			return RunConfig{}, fmt.Errorf("access entry without repo")
		}
		if a.Scope != "read" && a.Scope != "read/write" {
			return RunConfig{}, fmt.Errorf("access entry for %q has invalid scope %q", a.Repo, a.Scope)
		}
		access = append(access, a)
	}

	mem := def.Memory
	if mem.Kind == "" {
		mem.Kind = "none"
	}
	switch mem.Kind {
	case "chat":
		if p.ChatID == "" {
			return RunConfig{}, fmt.Errorf("chat memory needs a chat id")
		}
		if mem.Key == "" {
			mem.Key = "telegram:" + p.ChatID
		}
		if mem.File == "" {
			mem.File = "convo.md"
		}
	case "issue":
		if mem.Key == "" {
			return RunConfig{}, fmt.Errorf("issue memory needs an explicit key")
		}
	case "none":
	default:
		return RunConfig{}, fmt.Errorf("unknown memory kind %q", mem.Kind)
	}

	cfg := RunConfig{
		Agent:          def.Agent,
		Backend:        backend,
		Model:          model,
		Effort:         effort,
		TimeoutSeconds: timeout,
		Access:         access,
		PromptText:     def.Prompt,
		PromptAppend:   def.PromptAppend,
		StyleFile:      def.StyleFile,
		Memory:         mem,
		Callback:       Callback{Type: "telegram", ChatID: p.ChatID, ReplyToMessageID: p.MessageID},
		Request:        p.Text,
		Worker:         def.Worker,
	}
	if def.PromptFile != nil {
		cfg.Prompt = *def.PromptFile
	}
	return cfg, nil
}

// Load parses a RunConfig JSON document, rejecting unknown fields so a typo'd
// grant can't silently widen or weaken a run.
func Load(raw []byte) (RunConfig, error) {
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	var cfg RunConfig
	if err := dec.Decode(&cfg); err != nil {
		return RunConfig{}, fmt.Errorf("invalid run config: %w", err)
	}
	if cfg.TimeoutSeconds <= 0 {
		return RunConfig{}, fmt.Errorf("run config needs timeout_seconds > 0 (timeouts come from config)")
	}
	return cfg, nil
}
