# claude-cli-api

An OpenAI-compatible API server that wraps the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code). Send HTTP requests, get back completions — Claude does the work including reading files, writing code, running commands, and anything else the CLI can do.

**No API key management. No SDK. Just the CLI you already have, exposed as an HTTP endpoint.**

## How It Works

```
┌──────────────┐       HTTP        ┌──────────────────┐      spawn/tmux      ┌─────────────┐
│  Your App    │  ──────────────▶  │  claude-cli-api  │  ─────────────────▶  │  Claude CLI  │
│  (any lang)  │  ◀──────────────  │  (Node.js)       │  ◀─────────────────  │  (claude -p) │
└──────────────┘   JSON response   └──────────────────┘   structured JSON    └─────────────┘
```

Two operating modes:

| Mode | How | Best For |
|------|-----|----------|
| **pipe** (default) | Spawns `claude -p --output-format json` per request | Stateless, reliable, one-shot tasks |
| **tmux** | Persistent tmux session with text injection + screen capture | Stateful conversations, slash commands |

## Prerequisites

- [Node.js](https://nodejs.org/) >= 18
- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) installed and authenticated (`claude login`)
- [tmux](https://github.com/tmux/tmux) (only needed for tmux mode)

## Quick Start

```bash
git clone https://github.com/gatordevin/claude-cli-api.git
cd claude-cli-api

# Start the server (pipe mode, port 8787)
node server.js

# Or with options
node server.js --port 3000 --mode tmux --model opus
```

### Send a request

```bash
curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "sonnet",
    "messages": [{"role": "user", "content": "What is 2+2?"}]
  }'
```

### Response (OpenAI-compatible)

```json
{
  "id": "chatcmpl-abc123",
  "object": "chat.completion",
  "model": "sonnet",
  "choices": [{
    "index": 0,
    "message": {"role": "assistant", "content": "4"},
    "finish_reason": "stop"
  }],
  "usage": {
    "prompt_tokens": 3,
    "completion_tokens": 5,
    "total_tokens": 8
  },
  "_claude_meta": {
    "mode": "pipe",
    "cost_usd": 0.025,
    "session_id": "abc-123",
    "tool_uses": [],
    "timed_out": false
  }
}
```

## It Can Do Real Work

Unlike a plain text completion API, this gives Claude full CLI access. It can read files, write code, run commands — anything the CLI can do:

```bash
# Create a file
curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "Create a snake game at /tmp/snake.html and open it"}]
  }'

# Edit existing code
curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [
      {"role": "system", "content": "You are working in /path/to/my/project"},
      {"role": "user", "content": "Fix the bug in auth.js where tokens expire too early"}
    ]
  }'
```

## API Reference

### Completions

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/chat/completions` | POST | OpenAI-compatible chat completion |
| `/v1/models` | GET | List available models |
| `/health` | GET | Health check |

#### POST /v1/chat/completions

```json
{
  "model": "sonnet",
  "messages": [
    {"role": "system", "content": "optional system prompt"},
    {"role": "user", "content": "your prompt here"}
  ],
  "timeout": 120,
  "max_budget_usd": 0.50
}
```

**Extra fields** (beyond OpenAI spec):
- `timeout` — seconds before giving up (default: 120)
- `max_budget_usd` — max spend per request
- `tmux_session` — target tmux session name (tmux mode)

### Session Control

These map to Claude CLI slash commands. In tmux mode they send the actual command to the live session. In pipe mode they return server-tracked stats or graceful no-ops.

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/session/clear` | POST | Clear conversation context (`/clear`) |
| `/v1/session/compact` | POST | Compress context to save tokens (`/compact`) |
| `/v1/session/model` | POST | Switch model (`/model <name>`) |
| `/v1/session/fast` | POST | Toggle fast output mode (`/fast`) |
| `/v1/session/resume` | POST | Resume a previous session (`/resume`) |
| `/v1/session/command` | POST | Send any arbitrary slash command |
| `/v1/session/cost` | GET | Token and cost usage (`/cost`) |
| `/v1/session/status` | GET | Session info (`/status`) |
| `/v1/session/permissions` | GET | View permissions (`/permissions`) |

#### Examples

```bash
# Switch model
curl -X POST http://localhost:8787/v1/session/model \
  -d '{"model": "haiku"}'

# Clear context (tmux mode)
curl -X POST http://localhost:8787/v1/session/clear

# Check spend
curl http://localhost:8787/v1/session/cost

# Send any slash command (tmux mode)
curl -X POST http://localhost:8787/v1/session/command \
  -d '{"command": "/mcp", "wait_ms": 5000}'
```

### Tmux Control (tmux mode only)

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/v1/tmux/status` | GET | Check tmux session status |
| `/v1/tmux/capture` | GET | Capture current pane output |
| `/v1/tmux/create` | POST | Create a new Claude tmux session |

## Shell Injection Script

`inject.sh` lets you send prompts to a running Claude tmux session from the command line:

```bash
# Fire and forget
./inject.sh "write a hello world"

# Wait and capture the response
./inject.sh --capture "what is 2+2"

# Pipe mode
echo "fix the bug" | ./inject.sh --capture

# Target a specific session
./inject.sh --session my-claude --capture "do something"
```

## CLI Options

```
node server.js [options]

--port <number>     Port to listen on (default: 8787)
--mode <pipe|tmux>  Operating mode (default: pipe)
--model <name>      Default model: opus, sonnet, haiku (default: sonnet)
--session <name>    Tmux session name (default: claude)
```

## Using With Other Tools

### Python (OpenAI SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8787/v1",
    api_key="not-needed"
)

response = client.chat.completions.create(
    model="sonnet",
    messages=[{"role": "user", "content": "Hello!"}]
)
print(response.choices[0].message.content)
```

### JavaScript

```javascript
const response = await fetch("http://localhost:8787/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "sonnet",
    messages: [{ role: "user", content: "Hello!" }]
  })
});
const data = await response.json();
console.log(data.choices[0].message.content);
```

### LangChain

```python
from langchain_openai import ChatOpenAI

llm = ChatOpenAI(
    base_url="http://localhost:8787/v1",
    api_key="not-needed",
    model="sonnet"
)
result = llm.invoke("Hello!")
```

### Open WebUI / LibreChat / etc.

Point any OpenAI-compatible frontend at `http://localhost:8787/v1` with any API key.

## Architecture

```
server.js          — HTTP server, request routing, response formatting
inject.sh          — Standalone shell script for tmux text injection
```

**Pipe mode flow:**
1. Receive HTTP request
2. Spawn `claude -p --output-format json --debug-file <tmp>`
3. Wait for process to exit
4. Parse JSON response + debug log for tool use
5. Return OpenAI-formatted response

**Tmux mode flow:**
1. Receive HTTP request
2. Ensure tmux session exists (create if needed)
3. `tmux send-keys` to inject the prompt
4. Poll `tmux capture-pane` until prompt symbol reappears
5. Extract response text between injection and next prompt
6. Return OpenAI-formatted response

## License

MIT
