#!/usr/bin/env node
/**
 * Claude CLI API Server — OpenAI-compatible endpoint wrapping Claude CLI
 *
 * Two modes:
 *   pipe   — spawns `claude -p` per request (reliable, stateless)
 *   tmux   — persistent tmux session with text injection + capture (stateful)
 *
 * Usage:
 *   node server.js [--port 8787] [--mode pipe|tmux] [--session claude] [--model sonnet]
 *
 * Endpoints:
 *   POST /v1/chat/completions   — OpenAI-compatible completions
 *   GET  /v1/models             — list available models
 *   GET  /health                — health check
 */

import { createServer } from "http";
import { spawn, execSync } from "child_process";
import { randomUUID } from "crypto";
import { readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// ── Config ──────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = parseInt(getArg("port", "8787"), 10);
const MODE = getArg("mode", "pipe"); // pipe | tmux
const TMUX_SESSION = getArg("session", "claude");
const DEBUG_DIR = join(tmpdir(), "claude-api-debug");
const MODEL = getArg("model", "sonnet");

// ── Helpers ─────────────────────────────────────────────────────────────────

function jsonResponse(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

/** Convert OpenAI messages array to a single prompt string */
function messagesToPrompt(messages) {
  return messages
    .map((m) => {
      const role = m.role === "assistant" ? "Assistant" : m.role === "system" ? "System" : "Human";
      return `${role}: ${m.content}`;
    })
    .join("\n\n");
}

/** Format response as OpenAI chat completion */
function openAIResponse(text, model, usage = {}) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model || "claude-cli",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: usage.input_tokens || 0,
      completion_tokens: usage.output_tokens || 0,
      total_tokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
    },
  };
}

// ── Pipe Mode ───────────────────────────────────────────────────────────────

function runPipeMode(prompt, options = {}) {
  return new Promise((resolve, reject) => {
    const debugFile = join(DEBUG_DIR, `${randomUUID()}.log`);
    const cliArgs = [
      "-p",
      "--output-format", "json",
      "--debug-file", debugFile,
      "--model", options.model || MODEL,
      "--dangerously-skip-permissions",
    ];

    if (options.systemPrompt) {
      cliArgs.push("--system-prompt", options.systemPrompt);
    }

    if (options.allowedTools) {
      cliArgs.push("--allowedTools", ...options.allowedTools);
    }

    if (options.maxBudget) {
      cliArgs.push("--max-budget-usd", String(options.maxBudget));
    }

    cliArgs.push(prompt);

    const proc = spawn("claude", cliArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: options.timeout || 120000,
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("close", (code) => {
      let debugLog = "";
      try { debugLog = readFileSync(debugFile, "utf-8"); } catch {}

      // Parse tool use from debug log
      const toolUses = parseToolUseFromDebug(debugLog);

      if (code !== 0 && !stdout) {
        reject(new Error(`claude exited ${code}: ${stderr}`));
        return;
      }

      try {
        const result = JSON.parse(stdout);
        resolve({
          text: result.result || "",
          raw: result,
          toolUses,
          debugLog,
          usage: result.usage || {},
          cost: result.total_cost_usd || 0,
          sessionId: result.session_id,
        });
      } catch {
        // Non-JSON output, return as plain text
        resolve({
          text: stdout.trim(),
          raw: null,
          toolUses,
          debugLog,
          usage: {},
          cost: 0,
        });
      }
    });

    proc.on("error", reject);
  });
}

// ── Tmux Mode ───────────────────────────────────────────────────────────────

function tmuxSessionExists(session) {
  try {
    execSync(`tmux has-session -t "${session}" 2>/dev/null`);
    return true;
  } catch {
    return false;
  }
}

function tmuxCreateSession(session, options = {}) {
  const claudeArgs = ["claude"];
  if (options.model) claudeArgs.push("--model", options.model);
  if (options.systemPrompt) claudeArgs.push("--system-prompt", options.systemPrompt);
  if (options.verbose) claudeArgs.push("--verbose");

  const cmd = claudeArgs.join(" ");
  execSync(`tmux new-session -d -s "${session}" -x 200 -y 50 "${cmd}"`);
  // Wait for Claude to start
  return new Promise((resolve) => setTimeout(resolve, 3000));
}

function tmuxCapture(session, lines = 500) {
  try {
    return execSync(
      `tmux capture-pane -t "${session}" -p -S -${lines}`,
      { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 }
    );
  } catch {
    return "";
  }
}

function tmuxSendKeys(session, text) {
  // Escape special characters for tmux
  const escaped = text.replace(/'/g, "'\\''");
  execSync(`tmux send-keys -t "${session}" '${escaped}' Enter`);
}

/**
 * Poll tmux pane until Claude finishes responding.
 * Detects completion by looking for the input prompt line appearing
 * after our injected text.
 */
async function tmuxWaitForResponse(session, injectedPrompt, timeoutMs = 120000) {
  const startTime = Date.now();
  const preCapture = tmuxCapture(session);
  const preLineCount = preCapture.split("\n").length;

  // Wait a moment for Claude to start processing
  await new Promise((r) => setTimeout(r, 1000));

  while (Date.now() - startTime < timeoutMs) {
    await new Promise((r) => setTimeout(r, 500));

    const capture = tmuxCapture(session);
    const lines = capture.split("\n");

    // Look for the prompt symbol at the end indicating Claude is done
    const lastLines = lines.slice(-5);
    const hasPrompt = lastLines.some(
      (l) => /^[❯>]\s*$/.test(l.trim()) || /^claude[- ]?code/i.test(l.trim())
    );

    if (hasPrompt && lines.length > preLineCount + 2) {
      // Extract the response between our prompt and the next input prompt
      const responseLines = [];
      let capturing = false;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (!capturing && line.includes(injectedPrompt.substring(0, 50))) {
          capturing = true;
          continue;
        }

        if (capturing) {
          if (/^[❯>]\s*$/.test(line.trim())) break;
          responseLines.push(line);
        }
      }

      return {
        text: responseLines.join("\n").trim(),
        fullCapture: capture,
      };
    }
  }

  // Timeout — return what we have
  const finalCapture = tmuxCapture(session);
  return {
    text: finalCapture.split("\n").slice(preLineCount).join("\n").trim(),
    fullCapture: finalCapture,
    timedOut: true,
  };
}

async function runTmuxMode(prompt, options = {}) {
  const session = options.session || TMUX_SESSION;

  // Ensure session exists
  if (!tmuxSessionExists(session)) {
    await tmuxCreateSession(session, options);
  }

  // Inject the prompt
  tmuxSendKeys(session, prompt);

  // Wait for and capture response
  const result = await tmuxWaitForResponse(session, prompt, options.timeout || 120000);

  return {
    text: result.text,
    fullCapture: result.fullCapture,
    timedOut: result.timedOut || false,
    toolUses: [],
    usage: {},
  };
}

// ── Debug Log Parsing ───────────────────────────────────────────────────────

function parseToolUseFromDebug(debugLog) {
  if (!debugLog) return [];

  const toolUses = [];
  const lines = debugLog.split("\n");

  for (const line of lines) {
    // Look for tool use patterns in debug output
    const toolMatch = line.match(/\[tool[_-]?use\].*?name[=:]\s*["']?(\w+)/i);
    if (toolMatch) {
      toolUses.push({ tool: toolMatch[1], raw: line.trim() });
    }

    // Also catch "Running tool: X" patterns
    const runMatch = line.match(/Running tool:\s*(\w+)/i);
    if (runMatch) {
      toolUses.push({ tool: runMatch[1], raw: line.trim() });
    }

    // Catch Bash command executions
    const bashMatch = line.match(/\[Bash\]\s*(.+)/);
    if (bashMatch) {
      toolUses.push({ tool: "Bash", command: bashMatch[1].trim(), raw: line.trim() });
    }
  }

  return toolUses;
}

// ── HTTP Server ─────────────────────────────────────────────────────────────

let cumulativeCost = 0;
let requestCount = 0;
const startTime = Date.now();

const server = createServer(async (req, res) => {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);

  // ── Health ──
  if (url.pathname === "/health" && req.method === "GET") {
    return jsonResponse(res, 200, {
      status: "ok",
      mode: MODE,
      tmuxSession: MODE === "tmux" ? TMUX_SESSION : undefined,
      tmuxActive: MODE === "tmux" ? tmuxSessionExists(TMUX_SESSION) : undefined,
    });
  }

  // ── Models ──
  if (url.pathname === "/v1/models" && req.method === "GET") {
    return jsonResponse(res, 200, {
      object: "list",
      data: [
        { id: "claude-cli-opus", object: "model", created: Date.now(), owned_by: "anthropic" },
        { id: "claude-cli-sonnet", object: "model", created: Date.now(), owned_by: "anthropic" },
        { id: "claude-cli-haiku", object: "model", created: Date.now(), owned_by: "anthropic" },
      ],
    });
  }

  // ── Chat Completions ──
  if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return jsonResponse(res, 400, { error: { message: "Invalid JSON body" } });
    }

    const messages = body.messages || [];
    if (!messages.length) {
      return jsonResponse(res, 400, { error: { message: "messages array required" } });
    }

    // Extract system prompt if present
    const systemMessages = messages.filter((m) => m.role === "system");
    const chatMessages = messages.filter((m) => m.role !== "system");
    const systemPrompt = systemMessages.map((m) => m.content).join("\n") || undefined;

    // Build prompt from messages
    const prompt = chatMessages.length === 1 && chatMessages[0].role === "user"
      ? chatMessages[0].content
      : messagesToPrompt(chatMessages);

    // Map model names
    let model = MODEL;
    if (body.model) {
      if (body.model.includes("opus")) model = "opus";
      else if (body.model.includes("sonnet")) model = "sonnet";
      else if (body.model.includes("haiku")) model = "haiku";
    }

    const options = {
      model,
      systemPrompt,
      timeout: (body.timeout || 120) * 1000,
      maxBudget: body.max_budget_usd,
      session: body.tmux_session || TMUX_SESSION,
    };

    try {
      console.log(`[${new Date().toISOString()}] ${MODE} request | model=${model} | prompt=${prompt.substring(0, 80)}...`);

      const result = MODE === "tmux"
        ? await runTmuxMode(prompt, options)
        : await runPipeMode(prompt, options);

      const response = openAIResponse(result.text, model, result.usage);

      // Add extra metadata
      response._claude_meta = {
        mode: MODE,
        cost_usd: result.cost || 0,
        session_id: result.sessionId,
        tool_uses: result.toolUses || [],
        timed_out: result.timedOut || false,
      };

      // Track cumulative stats
      requestCount++;
      cumulativeCost += result.cost || 0;

      console.log(`[${new Date().toISOString()}] Response | ${result.text.substring(0, 100)}... | cost=$${result.cost || "?"} | total=$${cumulativeCost.toFixed(4)}`);

      return jsonResponse(res, 200, response);
    } catch (e) {
      console.error(`[${new Date().toISOString()}] Error:`, e.message);
      return jsonResponse(res, 500, {
        error: { message: e.message, type: "server_error" },
      });
    }
  }

  // ── Session Control (slash commands) ──────────────────────────────────────

  // Helper: send a slash command in tmux mode and capture result
  async function sendSlashCommand(session, command, waitMs = 3000) {
    if (!tmuxSessionExists(session)) {
      return { error: "tmux session not found", exists: false };
    }
    const preCap = tmuxCapture(session, 100);
    tmuxSendKeys(session, command);
    await new Promise((r) => setTimeout(r, waitMs));
    const postCap = tmuxCapture(session, 100);
    const preLines = preCap.split("\n").length;
    const newContent = postCap.split("\n").slice(preLines).join("\n").trim();
    return { output: newContent, fullCapture: postCap };
  }

  // POST /v1/session/clear — clear conversation context
  if (url.pathname === "/v1/session/clear" && req.method === "POST") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/clear");
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { status: "cleared", output: result.output });
    }
    return jsonResponse(res, 200, {
      status: "no-op",
      message: "Pipe mode is stateless — each request starts fresh. Use tmux mode for persistent sessions.",
    });
  }

  // POST /v1/session/compact — compress conversation context
  if (url.pathname === "/v1/session/compact" && req.method === "POST") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/compact", 10000);
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { status: "compacted", output: result.output });
    }
    return jsonResponse(res, 200, {
      status: "no-op",
      message: "Pipe mode is stateless — compaction not applicable.",
    });
  }

  // GET /v1/session/cost — get token/cost usage
  if (url.pathname === "/v1/session/cost" && req.method === "GET") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/cost");
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { output: result.output });
    }
    return jsonResponse(res, 200, {
      cumulative_cost_usd: cumulativeCost,
      total_requests: requestCount,
    });
  }

  // GET /v1/session/status — get session status
  if (url.pathname === "/v1/session/status" && req.method === "GET") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/status");
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { output: result.output });
    }
    return jsonResponse(res, 200, {
      mode: MODE,
      model: MODEL,
      uptime_s: Math.floor((Date.now() - startTime) / 1000),
      total_requests: requestCount,
      cumulative_cost_usd: cumulativeCost,
    });
  }

  // POST /v1/session/model — switch model
  if (url.pathname === "/v1/session/model" && req.method === "POST") {
    let body = {};
    try { body = await readBody(req); } catch {}

    const newModel = body.model;
    if (!newModel) {
      return jsonResponse(res, 400, { error: { message: "model field required" } });
    }

    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, `/model ${newModel}`);
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { status: "switched", model: newModel, output: result.output });
    }
    return jsonResponse(res, 200, {
      status: "note",
      message: `Pipe mode: pass model per-request in the body. Default remains ${MODEL}. Use --model flag to change default.`,
    });
  }

  // POST /v1/session/fast — toggle fast mode
  if (url.pathname === "/v1/session/fast" && req.method === "POST") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/fast");
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { status: "toggled", output: result.output });
    }
    return jsonResponse(res, 200, {
      status: "no-op",
      message: "Fast mode toggle only available in tmux mode.",
    });
  }

  // POST /v1/session/resume — resume a previous session
  if (url.pathname === "/v1/session/resume" && req.method === "POST") {
    let body = {};
    try { body = await readBody(req); } catch {}

    if (MODE === "tmux") {
      const cmd = body.session_id ? `/resume ${body.session_id}` : "/resume";
      const result = await sendSlashCommand(TMUX_SESSION, cmd, 5000);
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { status: "resumed", output: result.output });
    }
    if (body.session_id) {
      return jsonResponse(res, 200, {
        status: "note",
        message: `Use --continue or --resume ${body.session_id} flag when starting the server, or pass session_id in chat completion requests.`,
        session_id: body.session_id,
      });
    }
    return jsonResponse(res, 400, { error: { message: "session_id required for pipe mode resume" } });
  }

  // GET /v1/session/permissions — view permissions
  if (url.pathname === "/v1/session/permissions" && req.method === "GET") {
    if (MODE === "tmux") {
      const result = await sendSlashCommand(TMUX_SESSION, "/permissions");
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { output: result.output });
    }
    return jsonResponse(res, 200, {
      mode: "dangerously-skip-permissions",
      message: "Pipe mode runs with --dangerously-skip-permissions.",
    });
  }

  // POST /v1/session/command — send any arbitrary slash command (escape hatch)
  if (url.pathname === "/v1/session/command" && req.method === "POST") {
    let body = {};
    try { body = await readBody(req); } catch {}

    const command = body.command;
    if (!command) {
      return jsonResponse(res, 400, { error: { message: "command field required (e.g. '/mcp')" } });
    }

    if (MODE === "tmux") {
      const waitMs = body.wait_ms || 5000;
      const result = await sendSlashCommand(TMUX_SESSION, command, waitMs);
      if (result.error) return jsonResponse(res, 404, { error: { message: result.error } });
      return jsonResponse(res, 200, { command, output: result.output });
    }
    return jsonResponse(res, 400, {
      error: { message: "Arbitrary slash commands only supported in tmux mode." },
    });
  }

  // ── Tmux Control ──
  if (url.pathname === "/v1/tmux/status" && req.method === "GET") {
    return jsonResponse(res, 200, {
      session: TMUX_SESSION,
      exists: tmuxSessionExists(TMUX_SESSION),
      capture: tmuxSessionExists(TMUX_SESSION) ? tmuxCapture(TMUX_SESSION, 50) : null,
    });
  }

  if (url.pathname === "/v1/tmux/capture" && req.method === "GET") {
    const lines = parseInt(url.searchParams.get("lines") || "200", 10);
    if (!tmuxSessionExists(TMUX_SESSION)) {
      return jsonResponse(res, 404, { error: { message: "tmux session not found" } });
    }
    return jsonResponse(res, 200, {
      session: TMUX_SESSION,
      capture: tmuxCapture(TMUX_SESSION, lines),
    });
  }

  if (url.pathname === "/v1/tmux/create" && req.method === "POST") {
    let body = {};
    try { body = await readBody(req); } catch {}

    if (tmuxSessionExists(TMUX_SESSION)) {
      return jsonResponse(res, 409, { error: { message: "session already exists" } });
    }

    await tmuxCreateSession(TMUX_SESSION, body);
    return jsonResponse(res, 201, { session: TMUX_SESSION, status: "created" });
  }

  // ── 404 ──
  jsonResponse(res, 404, { error: { message: "not found" } });
});

// ── Startup ─────────────────────────────────────────────────────────────────

// Ensure debug dir exists
try { execSync(`mkdir -p "${DEBUG_DIR}"`); } catch {}

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════╗
║  Claude CLI API Server                               ║
║  Mode: ${MODE.padEnd(46)}║
║  Port: ${String(PORT).padEnd(46)}║
║  Model: ${MODEL.padEnd(45)}║
${MODE === "tmux" ? `║  Tmux Session: ${TMUX_SESSION.padEnd(38)}║\n` : ""}╠══════════════════════════════════════════════════════╣
║  Completions                                         ║
║  POST /v1/chat/completions  — OpenAI-compatible      ║
║  GET  /v1/models            — list models             ║
║  GET  /health               — health check            ║
╠══════════════════════════════════════════════════════╣
║  Session Control                                     ║
║  POST /v1/session/clear     — clear context           ║
║  POST /v1/session/compact   — compress context        ║
║  POST /v1/session/model     — switch model            ║
║  POST /v1/session/fast      — toggle fast mode        ║
║  POST /v1/session/resume    — resume session          ║
║  POST /v1/session/command   — any slash command       ║
║  GET  /v1/session/cost      — token/cost usage        ║
║  GET  /v1/session/status    — session info            ║
║  GET  /v1/session/permissions — view permissions      ║
${MODE === "tmux" ? `╠══════════════════════════════════════════════════════╣
║  Tmux                                                ║
║  GET  /v1/tmux/status       — session status          ║
║  GET  /v1/tmux/capture      — capture pane output     ║
║  POST /v1/tmux/create       — create tmux session     ║\n` : ""}╚══════════════════════════════════════════════════════╝
  `);
});
