export type JSONSchema = Record<string, unknown>;

export interface ToolMetadata {
  name: string;
  description: string;
  inputSchema: JSONSchema;
}

export interface MCPServerConfig {
  configPath: string;
  serverKey: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  mozartExclude?: boolean;
}

export type DiscoveryStatus = 'ok' | 'connect_failed' | 'list_failed' | 'self_excluded' | 'config_excluded';

export interface DiscoveryResult {
  server: MCPServerConfig;
  status: DiscoveryStatus;
  tools: ToolMetadata[];
  error?: string;
  durationMs: number;
}

export interface ToolEntry {
  configPath: string;
  serverKey: string;
  toolName: string;
  description: string;
  augmentedDescription?: string;
  inputSchema: JSONSchema;
  hash: string;
  vector: Float32Array;
}

export interface Recommendation {
  server: string;
  tool: string;
  score: number;
  reason: string;
}

export interface RecommendInput {
  query: string;
  topK?: number;
  threshold?: number;
}

export interface RecommendMeta {
  indexed_tools: number;
  considered: number;
  above_threshold: number;
  threshold: number;
  embedding_ms: number;
  scoring_ms: number;
}

export interface RecommendResponse {
  query: string;
  recommendations: Recommendation[];
  meta: RecommendMeta;
}

export interface UserConfig {
  threshold?: number;
  topK?: number;
  extraConfigPaths?: string[];
  verbose?: boolean;
  strict?: boolean;
}

export interface MCPConfigFile {
  mcpServers: Record<string, {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    mozartExclude?: boolean;
  }>;
}

export interface Embedder {
  embed(text: string): Promise<Float32Array>;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  dimensions: number;
}

export type EmbedderFactory = () => Promise<Embedder>;

export const enum MozartErrorCode {
  CONFIG_NOT_FOUND = 'CONFIG_NOT_FOUND',
  CONFIG_INVALID = 'CONFIG_INVALID',
  DISCOVERY_FAILED = 'DISCOVERY_FAILED',
  EMBEDDING_FAILED = 'EMBEDDING_FAILED',
  INDEX_LOAD_FAILED = 'INDEX_LOAD_FAILED',
  INDEX_PERSIST_FAILED = 'INDEX_PERSIST_FAILED',
  MODEL_DOWNLOAD_FAILED = 'MODEL_DOWNLOAD_FAILED',
}

export class MozartError extends Error {
  constructor(message: string, public readonly code: MozartErrorCode) {
    super(message);
    this.name = 'MozartError';
  }
}
