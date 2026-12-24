export interface RedRelayClientOptions {
  uri?: string;
  url?: string;
  token?: string;
  ticket?: string;
  nodeId?: string;
  useTicketAuth?: boolean;
  db?: number;
  app?: string;
  timeoutMs?: number;
  maxPending?: number;
  maxBufferedBytes?: number;
  consistency?: "strong" | "fast";
  retryReads?: boolean;
  /** Batch same-tick commands into one pipeline frame. Default: true; set false to opt out. */
  autoPipeline?: boolean;
  allowInsecure?: boolean;
  pingIntervalMs?: number;
}
export interface ParsedRedRelayUri {
  url: string;
  token?: string;
  db: number;
  nodeId?: string;
  app?: string;
  consistency?: "strong" | "fast";
  autoPipeline?: boolean;
  allowInsecure?: boolean;
  timeoutMs?: number;
}
export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  correlationId?: string;
  consistency?: "strong" | "fast";
  idempotencyKey?: string;
  retryIdempotentWrites?: boolean;
}
export function parseRedRelayUri(rawUri: string, opts?: { allowInsecure?: boolean }): ParsedRedRelayUri;
export function buildRedRelayUri(opts: { baseUrl?: string; token: string; db?: number; nodeId?: string; app?: string; consistency?: "strong" | "fast" }): string;
export function maskRedRelayUri(rawUri: string): string;
export interface RedRelayHubNotice {
  nodeId: string | null;
  message: string;
  ts: string;
}
export class RedRelayClient {
  lastNotice: RedRelayHubNotice | null;
  constructor(opts?: string | RedRelayClientOptions);
  on(event: "notice" | "revoked" | "disconnected" | "pubsub" | "message" | "pmessage", listener: (...args: any[]) => void): this;
  off(event: "notice" | "revoked" | "disconnected" | "pubsub" | "message" | "pmessage", listener: (...args: any[]) => void): this;
  connect(): Promise<this>;
  connectWithTicket(): Promise<this>;
  fetchWsTicket(): Promise<string>;
  close(): void;
  getLatencyMetrics(): Record<string, unknown>;
  resetMetrics(): void;
  cmd<T = unknown>(cmdArray: (string | number)[], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  pipeline(commands: (string | number)[][], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  multi(commands: (string | number)[][], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  ping(opts?: ExecOptions): Promise<string>;
  get(key: string, opts?: ExecOptions): Promise<string | null>;
  set(key: string, val: string | number, exSec?: number, opts?: ExecOptions): Promise<string>;
  del(...keys: string[]): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  mset(obj: Record<string, string | number>): Promise<string>;
  expire(key: string, seconds: number, opts?: ExecOptions): Promise<number>;
  ttl(key: string, opts?: ExecOptions): Promise<number>;
  incr(key: string, opts?: ExecOptions): Promise<number>;
  decr(key: string, opts?: ExecOptions): Promise<number>;
  exists(...keys: string[]): Promise<number>;
  publish(channel: string, message: string, opts?: ExecOptions): Promise<number>;
  subscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  unsubscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  psubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
  punsubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
}
export class RedRelayIORedis {
  constructor(opts?: string | RedRelayClientOptions | RedRelayClient, extraOpts?: RedRelayClientOptions);
  call(cmd: string, ...args: (string | number)[]): Promise<any>;
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, val: string | number, ...extra: (string | number)[]): Promise<string>;
  del(...keys: string[]): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  mset(...args: any[]): Promise<string>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, fieldOrObj: any, val?: any): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  lpush(key: string, ...vals: (string | number)[]): Promise<number>;
  rpush(key: string, ...vals: (string | number)[]): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  sadd(key: string, ...members: (string | number)[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  zadd(key: string, ...args: (string | number)[]): Promise<number>;
  zrange(key: string, start: number, stop: number, ...rest: string[]): Promise<string[]>;
  expire(key: string, sec: number): Promise<number>;
  ttl(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  pipeline(): any;
  multi(): any;
  getLatencyMetrics(): Record<string, unknown>;
  disconnect(): void;
  publish(channel: string, message: string): Promise<number>;
  subscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  unsubscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  psubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
  punsubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
  quit(): Promise<string>;
}
export class RedRelayEdgeClient {
  constructor(opts?: string | (RedRelayClientOptions & { fetch?: typeof fetch }));
  cmd<T = any>(cmdArray: (string | number)[], opts?: ExecOptions): Promise<T>;
  pipeline(commands: (string | number)[][], opts?: ExecOptions & { atomic?: boolean }): Promise<any[]>;
  multi(commands: (string | number)[][], opts?: ExecOptions): Promise<any[]>;
  ping(opts?: ExecOptions): Promise<string>;
  get(key: string, opts?: ExecOptions): Promise<string | null>;
  set(key: string, val: string | number, exSec?: number, opts?: ExecOptions): Promise<string>;
  del(...keys: string[]): Promise<number>;
  del(...args: [...keys: string[], opts: ExecOptions]): Promise<number>;
  incr(key: string, opts?: ExecOptions): Promise<number>;
  decr(key: string, opts?: ExecOptions): Promise<number>;
  expire(key: string, sec: number, opts?: ExecOptions): Promise<number>;
  ttl(key: string, opts?: ExecOptions): Promise<number>;
  hget(key: string, field: string, opts?: ExecOptions): Promise<string | null>;
  hset(key: string, field: string, val: string | number, opts?: ExecOptions): Promise<number>;
  hgetall(key: string, opts?: ExecOptions): Promise<Record<string, string>>;
  publish(channel: string, message: string, opts?: ExecOptions): Promise<number>;
}


