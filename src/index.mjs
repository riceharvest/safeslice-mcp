/**
 * Zero-dependency JavaScript/TypeScript SDK + Vercel AI SDK rerank adapter for SafeSlice (api.vitalfew.dev).
 */

export const DEFAULT_BASE_URL = "https://api.vitalfew.dev";
export const DEFAULT_MODEL = "safeslice/safeslice-v2";

const VALID_FIREWALLS = new Set(["balanced", "strict", "high_precision"]);
const VALID_MODES = new Set(["text", "log"]);
const VALID_X402_AMOUNTS = new Set([1, 5, 20, 50]);
const CTRL_RE = /[\r\n\x00]/;

export class SafeSliceError extends Error {
  constructor(message, { statusCode = null, code = "SAFESLICE_ERROR", recovery = null, retryAfter = null, body = null } = {}) {
    super(message);
    this.name = "SafeSliceError";
    this.statusCode = statusCode;
    this.code = code;
    this.recovery = recovery;
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

function validateBaseUrl(baseUrl) {
  const raw = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (!raw || CTRL_RE.test(raw)) {
    throw new TypeError("baseUrl must be a valid HTTP(S) URL without control characters.");
  }
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError(`baseUrl must use http(s) protocol (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("baseUrl must not contain embedded credentials.");
  }
  return raw;
}

function validateApiKey(apiKey) {
  if (apiKey == null) return null;
  const cleaned = String(apiKey).trim();
  if (!cleaned) return null;
  if (CTRL_RE.test(cleaned)) {
    throw new TypeError("apiKey must not contain CR, LF, or NUL characters.");
  }
  return cleaned;
}

function validateFirewall(profile = "balanced") {
  const norm = String(profile).trim().toLowerCase();
  if (!VALID_FIREWALLS.has(norm)) {
    throw new RangeError(`firewallProfile must be one of balanced, strict, high_precision (got ${profile})`);
  }
  return norm;
}

async function handleResponse(resp) {
  const rawText = await resp.text();
  let parsed = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }
  if (!resp.ok) {
    const retryRaw = resp.headers.get("retry-after");
    const retryAfter = retryRaw && Number.isFinite(Number(retryRaw)) ? Number(retryRaw) : null;
    let code = `HTTP_${resp.status}`;
    let message = `SafeSlice API request failed with HTTP ${resp.status}`;
    let recovery = null;
    if (parsed && typeof parsed === "object") {
      if (parsed.recovery && typeof parsed.recovery === "object") recovery = parsed.recovery;
      else if (parsed.error && typeof parsed.error === "object") recovery = parsed.error;
      if (typeof parsed.error === "string" && parsed.error.trim()) code = parsed.error.trim();
      else if (recovery && typeof recovery.code === "string") code = recovery.code;
      if (typeof parsed.message === "string" && parsed.message.trim()) message = parsed.message.trim();
      else if (typeof parsed.detail === "string" && parsed.detail.trim()) message = parsed.detail.trim();
    } else if (rawText.trim()) {
      message = rawText.trim().slice(0, 500);
    }
    throw new SafeSliceError(message, {
      statusCode: resp.status,
      code,
      recovery,
      retryAfter,
      body: parsed ?? rawText.slice(0, 500),
    });
  }
  if (parsed === null) {
    throw new SafeSliceError(`SafeSlice returned invalid JSON (HTTP ${resp.status})`, {
      statusCode: resp.status,
      code: "INVALID_JSON_RESPONSE",
      body: rawText.slice(0, 500),
    });
  }
  return parsed;
}

export class SafeSliceClient {
  constructor({ apiKey = process.env.SAFESLICE_API_KEY, baseUrl = process.env.SAFESLICE_BASE_URL || DEFAULT_BASE_URL, timeoutMs = 30_000, fetchImpl = globalThis.fetch } = {}) {
    this.apiKey = validateApiKey(apiKey);
    this.baseUrl = validateBaseUrl(baseUrl);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  _headers(extra = {}, requireAuth = true) {
    const hdrs = {
      Accept: "application/json",
      "User-Agent": "safeslice-js/0.1.0",
      ...extra,
    };
    if (this.apiKey) {
      hdrs.Authorization = `Bearer ${this.apiKey}`;
    } else if (requireAuth) {
      throw new SafeSliceError("Missing SafeSlice API key. Set SAFESLICE_API_KEY or pass { apiKey }.", {
        statusCode: 401,
        code: "API_KEY_REQUIRED",
      });
    }
    return hdrs;
  }

  async _fetch(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async slice({ query, text, maxTokens = null, firewallProfile = "balanced", mode = "text" }) {
    if (typeof query !== "string" || !query.trim()) throw new RangeError("query must be a non-empty string.");
    if (typeof text !== "string" || !text) throw new RangeError("text must be a non-empty string.");
    const modeNorm = String(mode).trim().toLowerCase();
    if (!VALID_MODES.has(modeNorm)) throw new RangeError("mode must be 'text' or 'log'.");
    const body = {
      query,
      text,
      firewall_profile: validateFirewall(firewallProfile),
      mode: modeNorm,
    };
    if (maxTokens != null) {
      if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 8192) {
        throw new RangeError("maxTokens must be an integer between 64 and 8192.");
      }
      body.max_tokens = maxTokens;
    }
    const resp = await this._fetch(`${this.baseUrl}/v1/slice`, {
      method: "POST",
      headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    const data = await handleResponse(resp);
    return {
      ...data,
      isClean: Number(data.quarantined_spans || 0) === 0 && (data.smuggling_flags || []).length === 0,
    };
  }

  async rerank({
    query,
    documents,
    model = DEFAULT_MODEL,
    topN = null,
    returnDocuments = false,
    firewallProfile = "balanced",
    hybridBm25 = false,
    rankFields = null,
  }) {
    if (typeof query !== "string" || !query.trim()) throw new RangeError("query must be a non-empty string.");
    if (!Array.isArray(documents) || documents.length === 0) {
      throw new RangeError("documents must be a non-empty array.");
    }
    if (documents.length > 256) {
      throw new RangeError("documents exceeds 256 per-call limit.");
    }
    const body = {
      model: String(model || DEFAULT_MODEL),
      query,
      documents,
      return_documents: Boolean(returnDocuments),
      firewall_profile: validateFirewall(firewallProfile),
      hybrid_bm25: Boolean(hybridBm25),
    };
    if (topN != null) {
      if (!Number.isInteger(topN) || topN < 1) throw new RangeError("topN must be a positive integer.");
      body.top_n = topN;
    }
    if (Array.isArray(rankFields)) body.rank_fields = rankFields;

    const resp = await this._fetch(`${this.baseUrl}/v1/rerank`, {
      method: "POST",
      headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    const data = await handleResponse(resp);
    const results = Array.isArray(data.results) ? data.results : [];
    const cleanResults = results.filter((r) => !r.quarantined);
    return {
      ...data,
      results,
      cleanResults,
      quarantinedCount: results.length - cleanResults.length,
    };
  }

  async guard({ documents, threshold = 0.5, model = "doc-guard" }) {
    if (!Array.isArray(documents) || documents.length === 0 || documents.length > 256) {
      throw new RangeError("documents must contain 1..256 strings.");
    }
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError("threshold must be a finite number between 0 and 1.");
    }
    const resp = await this._fetch(`${this.baseUrl}/v1/guard`, {
      method: "POST",
      headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ model, documents, threshold }),
    });
    return handleResponse(resp);
  }

  async balance() {
    const resp = await this._fetch(`${this.baseUrl}/v1/balance`, {
      method: "GET",
      headers: this._headers(),
    });
    return handleResponse(resp);
  }

  async requestX402Quote(amountUsd = 5) {
    if (!VALID_X402_AMOUNTS.has(amountUsd)) {
      throw new RangeError("amountUsd must be 1, 5, 20, or 50.");
    }
    const resp = await this._fetch(`${this.baseUrl}/v1/topup/x402`, {
      method: "POST",
      headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ amount_usd: amountUsd }),
    });
    if (resp.status === 402) {
      return resp.json();
    }
    return handleResponse(resp);
  }
}

/**
 * Vercel AI SDK-compatible reranking model adapter (`doRerank`).
 * Filters quarantined prompt-injected documents by default.
 */
export function createVercelRerankModel({
  apiKey = process.env.SAFESLICE_API_KEY,
  baseUrl = DEFAULT_BASE_URL,
  modelId = DEFAULT_MODEL,
  firewallProfile = "balanced",
  dropQuarantined = true,
  client = null,
} = {}) {
  const sdk = client || new SafeSliceClient({ apiKey, baseUrl });
  return {
    specificationVersion: "v3",
    provider: "safeslice",
    modelId,
    async doRerank({ documents, query, topN }) {
      const docs =
        documents && documents.type === "text"
          ? documents.values
          : documents && documents.type === "object"
            ? documents.values.map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
            : Array.isArray(documents)
              ? documents
              : [];
      const res = await sdk.rerank({
        query,
        documents: docs,
        model: modelId,
        topN: topN ?? null,
        returnDocuments: false,
        firewallProfile,
      });
      const items = dropQuarantined ? res.cleanResults : res.results;
      const warnings = [];
      if (res.quarantinedCount > 0) {
        warnings.push({
          type: "other",
          message: `SafeSlice quarantined ${res.quarantinedCount} prompt-injected document(s).`,
        });
      }
      return {
        ranking: items.map((item) => ({
          index: item.index,
          relevanceScore: item.relevance_score,
        })),
        warnings,
        response: {
          id: res.id,
          modelId: res.model,
          body: res,
        },
      };
    },
  };
}
