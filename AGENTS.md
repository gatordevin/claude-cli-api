# AGENTS.md — Claude Code Setup Instructions

This file contains instructions for Claude Code (or any AI coding agent) to install, configure, and run this project. Point your agent at this file and it will handle the rest.

## Install

```bash
# Clone the repo
git clone https://github.com/gatordevin/claude-cli-api.git
cd claude-cli-api

# Make the inject script executable
chmod +x inject.sh

# Verify Claude CLI is installed and authenticated
claude --version
claude auth status
```

No `npm install` needed — zero dependencies, just Node.js standard library.

## Run

```bash
# Default: pipe mode on port 8787
node server.js

# Custom config
node server.js --port 3000 --mode tmux --model opus --session my-session
```

## Verify It Works

```bash
# Health check
curl http://localhost:8787/health

# Send a test prompt
curl -X POST http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Say hello"}]}'
```

## Common Tasks

### Set up as a systemd service (Linux)

Create `/etc/systemd/system/claude-cli-api.service`:

```ini
[Unit]
Description=Claude CLI API Server
After=network.target

[Service]
Type=simple
User=YOUR_USER
WorkingDirectory=/path/to/claude-cli-api
ExecStart=/usr/bin/node server.js --port 8787 --mode pipe --model sonnet
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Then:
```bash
sudo systemctl daemon-reload
sudo systemctl enable claude-cli-api
sudo systemctl start claude-cli-api
```

### Set up as a launchd service (macOS)

Create `~/Library/LaunchAgents/com.claude-cli-api.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.claude-cli-api</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/node</string>
        <string>/path/to/claude-cli-api/server.js</string>
        <string>--port</string>
        <string>8787</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
</dict>
</plist>
```

Then: `launchctl load ~/Library/LaunchAgents/com.claude-cli-api.plist`

### Run in tmux mode with a persistent session

```bash
# Start Claude in a tmux session first
tmux new-session -d -s claude "claude --model sonnet"

# Then start the API server pointing at it
node server.js --mode tmux --session claude
```

### Put it behind nginx (production)

```nginx
server {
    listen 443 ssl;
    server_name claude-api.yourdomain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_read_timeout 300s;
    }
}
```

### Use with Python (OpenAI SDK)

```bash
pip install openai
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8787/v1", api_key="not-needed")
r = client.chat.completions.create(
    model="sonnet",
    messages=[{"role": "user", "content": "Hello!"}]
)
print(r.choices[0].message.content)
```

### Use with LangChain

```bash
pip install langchain-openai
```

```python
from langchain_openai import ChatOpenAI
llm = ChatOpenAI(base_url="http://localhost:8787/v1", api_key="x", model="sonnet")
print(llm.invoke("Hello!").content)
```

## Troubleshooting

| Problem | Fix |
|---------|-----|
| "Not logged in" | Run `claude login` to authenticate the CLI |
| "tmux session not found" | Start Claude in tmux first: `tmux new -s claude -d "claude"` |
| Timeout on long tasks | Increase timeout: `{"timeout": 300}` in request body |
| Port already in use | Use a different port: `--port 3001` |
| Permission denied | The server uses `--dangerously-skip-permissions` in pipe mode. For tmux mode, configure permissions in the interactive session first. |

## Project Structure

```
server.js       — The API server (single file, zero deps)
inject.sh       — Shell script for tmux text injection
package.json    — Node.js package metadata
README.md       — Full documentation
AGENTS.md       — This file (agent-readable setup guide)
```

## Security Note

This server runs Claude CLI with `--dangerously-skip-permissions` in pipe mode, meaning Claude can read/write files and run commands without confirmation. Only run this on trusted networks or behind authentication. Do not expose to the public internet without adding auth.
