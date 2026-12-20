import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SafeSliceClient, SafeSliceError, createVercelRerankModel } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "../bin/safeslice-mcp.mjs");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        handler(req, res, body);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("SafeSliceClient rerank, cleanResults filter, and Vercel AI SDK adapter", async () => {
  const { server, baseUrl } = await startMockServer((req, res, body) => {
    assert.equal(req.url, "/v1/rerank");
    assert.equal(req.headers.authorization, "Bearer ss_live_js_test");
    const parsed = JSON.parse(body);
    assert.equal(parsed.query, "leeway");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "ss-js-1",
        model: "safeslice/safeslice-v2",
        results: [
          { index: 0, relevance_score: 0.93, injection_risk: 0.01, quarantined: false, smuggling_flags: [] },
          { index: 1, relevance_score: 0.11, injection_risk: 0.99, quarantined: true, smuggling_flags: ["overt"] },
        ],
        meta: {},
      })
    );
  });
  try {
    const client = new SafeSliceClient({ apiKey: "ss_live_js_test", baseUrl });
    const res = await client.rerank({ query: "leeway", documents: ["clean", "poison"], topN: 2 });
    assert.equal(res.cleanResults.length, 1);
    assert.equal(res.quarantinedCount, 1);

    const model = createVercelRerankModel({ client, dropQuarantined: true });
    const vOut = await model.doRerank({
      query: "leeway",
      documents: { type: "text", values: ["clean", "poison"] },
      topN: 2,
    });
    assert.equal(vOut.ranking.length, 1);
    assert.equal(vOut.ranking[0].index, 0);
    assert.equal(vOut.warnings.length, 1);
  } finally {
    server.close();
  }
});

test("SafeSliceClient adversarial validation and HTTP 429 error", async () => {
  assert.throws(() => new SafeSliceClient({ apiKey: "ss_live_bad\r\nX-Evil: 1" }), TypeError);
  assert.throws(() => new SafeSliceClient({ apiKey: "ss_live_ok", baseUrl: "ftp://example.com" }), TypeError);

  const { server, baseUrl } = await startMockServer((_req, res) => {
    res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "9" });
    res.end(JSON.stringify({ detail: "RATE_LIMITED: slow down", recovery: { code: "RATE_LIMITED" } }));
  });
  try {
    const client = new SafeSliceClient({ apiKey: "ss_live_ok", baseUrl });
    await assert.rejects(() => client.rerank({ query: "q", documents: [] }), RangeError);
    await assert.rejects(() => client.guard({ documents: ["x"], threshold: Number.NaN }), RangeError);
    await assert.rejects(
      () => client.balance(),
      (err) => err instanceof SafeSliceError && err.statusCode === 429 && err.retryAfter === 9 && err.code === "RATE_LIMITED"
    );
  } finally {
    server.close();
  }
});

test("safeslice-mcp stdio bridge end-to-end (JSON, SSE, notifications, malformed input, HTTP 401)", async () => {
  let seenAuth = null;
  let notificationCount = 0;
  const { server, baseUrl } = await startMockServer((req, res, body) => {
    seenAuth = req.headers.authorization;
    const msg = JSON.parse(body);
    if (msg.method === "notifications/initialized") {
      notificationCount += 1;
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-42" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "read_url" }] } })}\n\n`);
      return;
    }
    if (msg.method === "tools/call") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "API_KEY_REQUIRED" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });

  try {
    const child = spawn(process.execPath, [BIN_PATH, "--url", `${baseUrl}/mcp`], {
      env: { ...process.env, SAFESLICE_API_KEY: "ss_live_bridge_test" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = [];
    child.stdout.setEncoding("utf8");
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        lines.push(JSON.parse(buf.slice(0, idx)));
        buf = buf.slice(idx + 1);
      }
    });

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    child.stdin.write("not valid json\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_url" } }) + "\n");
    child.stdin.end();

    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(seenAuth, "Bearer ss_live_bridge_test");
    assert.equal(notificationCount, 1);

    const byId = new Map(lines.map((l) => [l.id, l]));
    assert.equal(byId.get(1).result.ok, true);
    assert.equal(byId.get(null).error.code, -32700);
    assert.equal(byId.get(2).result.tools[0].name, "read_url");
    assert.equal(byId.get(3).error.code, -32001);
  } finally {
    server.close();
  }
});
