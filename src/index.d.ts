export declare const DEFAULT_BASE_URL: string;
export declare const DEFAULT_MODEL: string;

export type FirewallProfile = "balanced" | "strict" | "high_precision";

export interface SafeSliceClientOptions {
  apiKey?: string | null;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class SafeSliceError extends Error {
  statusCode: number | null;
  code: string;
  recovery: Record<string, unknown> | null;
  retryAfter: number | null;
  body: unknown;
}

export interface RerankItem {
  index: number;
  relevance_score: number;
  raw_logit?: number;
  injection_risk: number;
  quarantined: boolean;
  smuggling_flags: string[];
  verbatim_markdown?: string | null;
  document?: Record<string, unknown> | null;
}

export interface RerankResponse {
  id: string;
  model: string;
  results: RerankItem[];
  cleanResults: RerankItem[];
  quarantinedCount: number;
  meta: Record<string, unknown>;
  usage?: Record<string, unknown> | null;
}

export interface SliceResponse {
  id: string;
  markdown: string;
  tokens_in: number;
  tokens_out: number;
  reduction_pct: number;
  injection_risk: number;
  quarantined_spans: number;
  smuggling_flags: string[];
  isClean: boolean;
  usage?: Record<string, unknown> | null;
}

export class SafeSliceClient {
  constructor(options?: SafeSliceClientOptions);
  slice(params: {
    query: string;
    text: string;
    maxTokens?: number | null;
    firewallProfile?: FirewallProfile;
    mode?: "text" | "log";
  }): Promise<SliceResponse>;
  rerank(params: {
    query: string;
    documents: Array<string | Record<string, unknown>>;
    model?: string;
    topN?: number | null;
    returnDocuments?: boolean;
    firewallProfile?: FirewallProfile;
    hybridBm25?: boolean;
    rankFields?: string[] | null;
  }): Promise<RerankResponse>;
  guard(params: {
    documents: string[];
    threshold?: number;
    model?: string;
  }): Promise<Record<string, unknown>>;
  balance(): Promise<Record<string, unknown>>;
  requestX402Quote(amountUsd?: 1 | 5 | 20 | 50): Promise<Record<string, unknown>>;
}

export function createVercelRerankModel(options?: {
  apiKey?: string | null;
  baseUrl?: string;
  modelId?: string;
  firewallProfile?: FirewallProfile;
  dropQuarantined?: boolean;
  client?: SafeSliceClient | null;
}): {
  specificationVersion: "v3";
  provider: "safeslice";
  modelId: string;
  doRerank(params: {
    documents: { type: "text"; values: string[] } | { type: "object"; values: Record<string, unknown>[] } | string[];
    query: string;
    topN?: number;
  }): Promise<{
    ranking: Array<{ index: number; relevanceScore: number }>;
    warnings: Array<{ type: string; message: string }>;
    response: { id: string; modelId: string; body: RerankResponse };
  }>;
};
