#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio <-> Streamable-HTTP bridge for SafeSlice (https://api.vitalfew.dev/mcp).
 * Never logs API keys; enforces strict frame size limits; maps HTTP/network errors to JSON-RPC 2.0 errors.
 */
import process from "node:process";

const DEFAULT_ENDPOINT = "https://api.vitalfew.dev/mcp";
const MAX_LINE_BYTES = 16 * 1024 * 1024; // 16 MiB cap per JSON-RPC frame
const DEFAULT_TIMEOUT_MS = 30_000;
const CTRL_RE = /[\r\n\x00]/;

function parseArgs(argv) {
  let endpoint = process.env.SAFESLICE_MCP_URL || DEFAULT_ENDPOINT;
  let timeoutMs = Number(process.env.SAFESLICE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--url" && i + 1 < argv.length) {
      endpoint = argv[i + 1];
      i += 1;
    } else if (a === "--timeout-ms" && i + 1 < argv.length) {
      timeoutMs = Number(argv[i + 1]);
      i += 1;
    } else if (a === "--help" || a === "-h") {
      process.stderr.write(
        "Usage: safeslice-mcp [--url https://api.vitalfew.dev/mcp] [--timeout-ms 30000]\n" +
          "Set SAFESLICE_API_KEY in environment (Bearer ss_live_...).\n"
      );
      process.exit(0);
    }
  }
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported endpoint protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Endpoint URL must not contain embedded credentials.");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
    timeoutMs = DEFAULT_TIMEOUT_MS;
  }
  const apiKey = (process.env.SAFESLICE_API_KEY || "").trim();
  if (apiKey && CTRL_RE.test(apiKey)) {
    throw new Error("SAFESLICE_API_KEY contains invalid control characters.");
  }
  return { endpoint: parsed.toString(), timeoutMs, apiKey };
}

function writeFrame(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function rpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

function httpStatusToRpcCode(status) {
  if (status === 401) return -32001;
  if (status === 402) return -32002;
  if (status === 429) return -32003;
  return -32000;
}

function parseSseFrames(text) {
  const frames = [];
  let dataLines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine === "") {
      if (dataLines.length > 0) {
        const joined = dataLines.join("\n").trim();
        dataLines = [];
        if (joined) {
          frames.push(JSON.parse(joined));
        }
      }
      continue;
    }
    if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  if (dataLines.length > 0) {
    const joined = dataLines.join("\n").trim();
    if (joined) frames.push(JSON.parse(joined));
  }
  return frames;
}

async function forwardRpc(config, msg, sessionState) {
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": "safeslice-mcp-bridge/0.1.0",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (sessionState.sessionId) {
    headers["Mcp-Session-Id"] = sessionState.sessionId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const resp = await fetch(config.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(msg),
      signal: controller.signal,
    });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) sessionState.sessionId = sid;

    if (resp.status === 202 || resp.status === 204) {
      return;
    }

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    const rawText = await resp.text();

    if (!resp.ok) {
      if (!hasId) return;
      let detail = rawText.slice(0, 500);
      try {
        const parsedErr = JSON.parse(rawText);
        if (parsedErr && parsedErr.jsonrpc === "2.0" && parsedErr.error) {
          writeFrame(parsedErr);
          return;
        }
        detail = parsedErr;
      } catch {
        // Keep raw snippet
      }
      writeFrame(
        rpcError(msg.id, httpStatusToRpcCode(resp.status), `Upstream HTTP ${resp.status}`, {
          status: resp.status,
          detail,
        })
      );
      return;
    }

    if (!rawText.trim()) {
      return;
    }

    if (contentType.includes("text/event-stream")) {
      const frames = parseSseFrames(rawText);
      for (const f of frames) writeFrame(f);
      return;
    }

    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      for (const item of parsed) writeFrame(item);
    } else {
      writeFrame(parsed);
    }
  } catch (err) {
    if (!hasId) return;
    const isTimeout = err && err.name === "AbortError";
    writeFrame(
      rpcError(
        msg.id,
        -32603,
        isTimeout ? `Upstream MCP request timed out after ${config.timeoutMs}ms` : `Upstream MCP error: ${err?.message || err}`
      )
    );
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  let config;
  try {
    config = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[safeslice-mcp] Startup error: ${err?.message || err}\n`);
    process.exit(1);
  }

  const sessionState = { sessionId: null };
  let buffer = Buffer.alloc(0);
  let pending = Promise.resolve();

  const processLine = (lineBuf) => {
    const trimmed = lineBuf.toString("utf8").trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeFrame(rpcError(null, -32700, "Parse error: invalid JSON frame"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeFrame(rpcError(null, -32600, "Invalid Request: expected JSON-RPC object"));
      return;
    }
    pending = pending.then(() => forwardRpc(config, parsed, sessionState));
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const nlIdx = buffer.indexOf(0x0a); // '\n'
      if (nlIdx === -1) {
        if (buffer.length > MAX_LINE_BYTES) {
          buffer = Buffer.alloc(0);
          writeFrame(rpcError(null, -32600, `Frame exceeded ${MAX_LINE_BYTES} byte limit`));
        }
        break;
      }
      const line = buffer.subarray(0, nlIdx);
      buffer = buffer.subarray(nlIdx + 1);
      if (line.length > MAX_LINE_BYTES) {
        writeFrame(rpcError(null, -32600, `Frame exceeded ${MAX_LINE_BYTES} byte limit`));
        continue;
      }
      processLine(line);
    }
  });

  process.stdin.on("end", () => {
    if (buffer.length > 0 && buffer.length <= MAX_LINE_BYTES) {
      processLine(buffer);
      buffer = Buffer.alloc(0);
    }
    pending.finally(() => process.exit(0));
  });
}

main();
