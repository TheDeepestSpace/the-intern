// the-intern: self-contained coordinator for the Telegram-style session flow.
//
// Subcommands:
//
//	resolve  trigger payload + agent definition -> resolved run config (JSON)
//	run      resolved run config -> agent session + memory + reply
//	send     send a Telegram message (MarkdownV2 with plain fallback)
//	react    set an emoji reaction on a Telegram message
//
// It duplicates (does not replace) the logic of telegram-session.yml and the
// scripts it calls; see README.md for scope and intentional differences.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runconfig"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/runner"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/session"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/telegram"
	"github.com/TheDeepestSpace/the-intern/the-intern/internal/trigger"
)

var version = "dev"

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "resolve":
		err = cmdResolve(os.Args[2:])
	case "run":
		err = cmdRun(os.Args[2:])
	case "session":
		err = cmdSession(os.Args[2:])
	case "send":
		err = cmdSend(os.Args[2:])
	case "react":
		err = cmdReact(os.Args[2:])
	case "version":
		fmt.Println("the-intern", version)
	case "-h", "--help", "help":
		usage()
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `usage: the-intern <command> [flags]

commands:
  resolve --trigger <file> --agent <file> [--out <file>] [--request-out <file>]
  run     --config <file> [--message-file <file>]
  session --stdio [--config <file>]
  send    [--chat-id id] [--reply-to id] [text | stdin | MESSAGE_TEXT]
  react   [--chat-id id] [--message-id id] [--emoji e]
  version
`)
}

func readFileArg(path, what string) ([]byte, error) {
	if path == "" {
		return nil, fmt.Errorf("missing required --%s", what)
	}
	if path == "-" {
		return io.ReadAll(os.Stdin)
	}
	return os.ReadFile(path)
}

// cmdResolve: trigger payload + agent definition -> RunConfig. The request
// text is untrusted third-party content: it is only ever written to files
// (never stdout/logs), matching resolve-agent.js's discipline.
func cmdResolve(args []string) error {
	fs := flag.NewFlagSet("resolve", flag.ExitOnError)
	triggerFile := fs.String("trigger", "", "trigger payload JSON (telegram message / client_payload); - for stdin")
	agentFile := fs.String("agent", "", "agent definition JSON")
	outFile := fs.String("out", "run-config.json", "where to write the resolved run config")
	requestOut := fs.String("request-out", "", "where to write the cleaned request text (defaults to inline in the run config)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	rawTrigger, err := readFileArg(*triggerFile, "trigger")
	if err != nil {
		return err
	}
	rawAgent, err := readFileArg(*agentFile, "agent")
	if err != nil {
		return err
	}

	var def runconfig.AgentDef
	dec := json.NewDecoder(strings.NewReader(string(rawAgent)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&def); err != nil {
		return fmt.Errorf("invalid agent definition: %w", err)
	}

	ev, err := trigger.FromTelegram(rawTrigger)
	if err != nil {
		return err
	}
	parsed, err := trigger.Match(ev, def.Params)
	if err != nil {
		return err
	}
	cfg, err := runconfig.Resolve(def, parsed)
	if err != nil {
		return err
	}

	if *requestOut != "" {
		if err := os.WriteFile(*requestOut, []byte(cfg.Request), 0o644); err != nil {
			return err
		}
		cfg.Request = "" // keep untrusted text out of the config file when split out
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(*outFile, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	// Log only structural facts, never the request text.
	fmt.Printf("resolved agent=%s backend=%s model=%s effort=%s timeout=%ds memory=%s access_entries=%d\n",
		cfg.Agent, cfg.Backend, cfg.Model, cfg.Effort, cfg.TimeoutSeconds, cfg.Memory.Kind, len(cfg.Access))
	return nil
}

func cmdRun(args []string) error {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	configFile := fs.String("config", "", "resolved run config JSON (the single input)")
	messageFile := fs.String("message-file", "", "file holding the request text (overrides the config's request field)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	raw, err := readFileArg(*configFile, "config")
	if err != nil {
		return err
	}
	cfg, err := runconfig.Load(raw)
	if err != nil {
		return err
	}
	message := cfg.Request
	if *messageFile != "" {
		b, err := os.ReadFile(*messageFile)
		if err != nil {
			return err
		}
		message = string(b)
	}
	res, err := runner.Run(cfg, message)
	if err != nil {
		return err
	}
	// Structural outcome only; the result text itself stays in result.json.
	fmt.Printf("run complete agent=%s backend=%s is_error=%v\n", cfg.Agent, cfg.Backend, res.IsError)
	return nil
}

// cmdSession: persistent, transport-independent session over stdio (NDJSON
// requests in, NDJSON events out — see docs/session-protocol.md).
func cmdSession(args []string) error {
	fs := flag.NewFlagSet("session", flag.ExitOnError)
	stdio := fs.Bool("stdio", false, "serve the session protocol on stdin/stdout")
	configFile := fs.String("config", "", "session config JSON (else the initialize request must carry it)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*stdio {
		return fmt.Errorf("session requires --stdio (the only transport in this build)")
	}
	var fileConfig []byte
	if *configFile != "" {
		raw, err := os.ReadFile(*configFile)
		if err != nil {
			return err
		}
		fileConfig = raw
	}
	os.Exit(session.ServeStdio(fileConfig, os.Stdin, os.Stdout, version))
	return nil
}

func cmdSend(args []string) error {
	fs := flag.NewFlagSet("send", flag.ExitOnError)
	chatID := fs.String("chat-id", os.Getenv("CHAT_ID"), "chat id (default $CHAT_ID)")
	replyTo := fs.String("reply-to", os.Getenv("REPLY_TO_MESSAGE_ID"), "message id to reply to (default $REPLY_TO_MESSAGE_ID)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	text := os.Getenv("MESSAGE_TEXT")
	if fs.NArg() > 0 {
		text = fs.Arg(0)
	}
	if text == "" {
		if raw, err := io.ReadAll(os.Stdin); err == nil {
			text = strings.TrimSpace(string(raw))
		}
	}
	client := telegram.NewClient(os.Getenv("TG_BOT_TOKEN"))
	if s := os.Getenv("TELEGRAM_SENT_SENTINEL_PATH"); s != "" {
		client.Sentinel = s
	}
	if err := client.Send(*chatID, *replyTo, text); err != nil {
		return err
	}
	fmt.Println("Telegram message sent successfully.")
	return nil
}

func cmdReact(args []string) error {
	fs := flag.NewFlagSet("react", flag.ExitOnError)
	chatID := fs.String("chat-id", os.Getenv("CHAT_ID"), "chat id (default $CHAT_ID)")
	messageID := fs.String("message-id", "", "message id (default $MESSAGE_ID or $REPLY_TO_MESSAGE_ID)")
	emoji := fs.String("emoji", os.Getenv("REACTION_EMOJI"), "reaction emoji (default 👀)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	id := *messageID
	if id == "" {
		id = os.Getenv("MESSAGE_ID")
	}
	if id == "" {
		id = os.Getenv("REPLY_TO_MESSAGE_ID")
	}
	client := telegram.NewClient(os.Getenv("TG_BOT_TOKEN"))
	// Reactions are best-effort, like react-telegram.js: report, exit 0.
	if err := client.React(*chatID, id, *emoji); err != nil {
		fmt.Fprintln(os.Stderr, "Telegram reaction failed:", err)
		return nil
	}
	fmt.Println("Telegram reaction sent successfully.")
	return nil
}
