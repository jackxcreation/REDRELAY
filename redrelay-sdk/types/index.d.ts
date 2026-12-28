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
  /** Optional public wss://<host>/redrelay-peer URL enabling Smart Hybrid Direct Mode. */
  directAcceptUrl?: string;
  /** Attached RedRelayPeerServer instance receiving the authenticated outbound peer WSS from the Edge Node. */
  directPeerServer?: RedRelayPeerServer;
  /** Timeout (ms) waiting for Direct Mode registration + authenticated ready ACK before falling back to Hub Relay. Default: 3000. */
  directHandshakeTimeoutMs?: number;
  /** Enable Zero-Trust Multi-Region Edge Relay Mesh (X25519 + Ed25519 + AES-256-GCM). Default: false. */
  mesh?: boolean;
  /** Token/client relay privacy policy. Default: "auto". */
  relayPolicy?: "auto" | "official_only" | "strict_two_hop";
  region?: string;
  country?: string;
  state?: string;
  lanIp?: string;
  ipv6?: string;
  /** Jittered retry backoff on Hub 429 Token rate limit errors. Default: true. */
  retryOnRateLimit?: boolean;
  /** Max jittered retries for 429 Token rate limit errors. Default: 3. */
  maxRateLimitRetries?: number;
  /** Silence single-line transport selection log on connect. Default: false. */
  silentMeshLog?: boolean;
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
  /** Optional per-command Redis DB index (0-31) for multiplexed connections. */
  db?: number;
}
export function parseRedRelayUri(rawUri: string, opts?: { allowInsecure?: boolean }): ParsedRedRelayUri;
export function buildRedRelayUri(opts: { baseUrl?: string; token: string; db?: number; nodeId?: string; app?: string; consistency?: "strong" | "fast" }): string;
export function maskRedRelayUri(rawUri: string): string;
export interface RedRelayHubNotice {
  nodeId: string | null;
  message: string;
  ts: string;
}
export interface RedRelayPeerServerOptions {
  server?: import("http").Server;
  publicKey?: string | Record<string, any> | import("crypto").KeyObject;
  kid?: string;
  jwks?: { keys: Record<string, any>[] } | Record<string, any>[];
  issuer?: string;
  audience?: string;
  clockSkewSec?: number;
}
export class RedRelayPeerServer {
  path: string;
  stats: {
    accepted: number;
    rejected: number;
    replaysRejected: number;
    queryTokenRejected: number;
    activePeers: number;
  };
  constructor(opts?: RedRelayPeerServerOptions);
  attach(httpServer: import("http").Server): this;
  detach(): this;
  close(): void;
  setPublicKey(kid: string, keyInput: string | Record<string, any> | import("crypto").KeyObject): this;
  setJwks(jwks: { keys: Record<string, any>[] } | Record<string, any>[]): this;
  on(event: "peer_connection" | "peer_ready" | "peer_close" | "rejected", listener: (...args: any[]) => void): this;
  off(event: "peer_connection" | "peer_ready" | "peer_close" | "rejected", listener: (...args: any[]) => void): this;
  getPeer(peerSessionId: string): any | null;
  waitForReady(peerSessionId: string, timeoutMs?: number): Promise<any>;
}
export function verifyPeerGrantJwt(
  token: string,
  opts?: {
    keysByKid?: Map<string, import("crypto").KeyObject>;
    defaultPublicKey?: string | Record<string, any> | import("crypto").KeyObject;
    issuer?: string;
    audience?: string;
    clockSkewSec?: number;
    nowSec?: number;
  }
): { ok: boolean; header?: Record<string, any>; claims?: Record<string, any>; error?: string };
export const DIRECT_PEER_PATH: "/redrelay-peer";
export class RedRelayClient {
  lastNotice: RedRelayHubNotice | null;
  transportMode: "hub" | "direct";
  readonly activeTransportTier: "TIER1_LAN" | "TIER2_WEBRTC_P2P" | "TIER3_REGIONAL_RELAY" | "TIER4_HUB_WSS" | "DIRECT_WSS";
  constructor(opts?: string | RedRelayClientOptions);
  on(event: "notice" | "revoked" | "disconnected" | "pubsub" | "message" | "pmessage" | "direct_ready" | "direct_fallback" | "mesh_fallback" | "mesh_migrated" | "mesh_revoked", listener: (...args: any[]) => void): this;
  off(event: "notice" | "revoked" | "disconnected" | "pubsub" | "message" | "pmessage" | "direct_ready" | "direct_fallback", listener: (...args: any[]) => void): this;
  connect(): Promise<this>;
  connectWithTicket(): Promise<this>;
  fetchWsTicket(): Promise<string>;
  getTransportMode(): "hub" | "direct";
  getDirectStats(): Record<string, unknown>;
  waitForDirectReady(): Promise<boolean>;
  close(): void;
  getLatencyMetrics(): Record<string, unknown>;
  resetMetrics(): void;
  cmd<T = unknown>(cmdArray: (string | number)[], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  pipeline(commands: (string | number)[][], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  multi(commands: (string | number)[][], timeoutOrOpts?: number | ExecOptions): Promise<any>;
  ping(opts?: ExecOptions): Promise<string>;
  get(key: string, opts?: ExecOptions): Promise<string | null>;
  set(key: string, val: string | number, opts?: ExecOptions): Promise<string>;
  set(key: string, val: string | number, exSec?: number, opts?: ExecOptions): Promise<string>;
  del(...keys: string[]): Promise<number>;
  del(...args: [...keys: string[], opts: ExecOptions]): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  mget(...args: [...keys: string[], opts: ExecOptions]): Promise<(string | null)[]>;
  mset(obj: Record<string, string | number>, opts?: ExecOptions): Promise<string>;
  expire(key: string, seconds: number, opts?: ExecOptions): Promise<number>;
  ttl(key: string, opts?: ExecOptions): Promise<number>;
  incr(key: string, opts?: ExecOptions): Promise<number>;
  decr(key: string, opts?: ExecOptions): Promise<number>;
  exists(...keys: string[]): Promise<number>;
  exists(...args: [...keys: string[], opts: ExecOptions]): Promise<number>;
  hget(key: string, field: string, opts?: ExecOptions): Promise<string | null>;
  hset(key: string, field: string | Record<string, string | number>, val?: string | number | ExecOptions, opts?: ExecOptions): Promise<number>;
  hgetall(key: string, opts?: ExecOptions): Promise<Record<string, string>>;
  hdel(key: string, ...fields: any[]): Promise<number>;
  lpush(key: string, ...vals: any[]): Promise<number>;
  rpush(key: string, ...vals: any[]): Promise<number>;
  lpop(key: string, opts?: ExecOptions): Promise<string | null>;
  rpop(key: string, opts?: ExecOptions): Promise<string | null>;
  lrange(key: string, start: number, stop: number, opts?: ExecOptions): Promise<string[]>;
  sadd(key: string, ...members: any[]): Promise<number>;
  srem(key: string, ...members: any[]): Promise<number>;
  smembers(key: string, opts?: ExecOptions): Promise<string[]>;
  zadd(key: string, score: number, member: string | number, opts?: ExecOptions): Promise<number>;
  zrange(key: string, start: number, stop: number, opts?: ExecOptions): Promise<string[]>;
  keys(pattern?: string, opts?: ExecOptions): Promise<string[]>;
  scan(cursor?: number | string, matchPattern?: string | null, count?: number | null, opts?: ExecOptions): Promise<[string, string[]]>;
  dbsize(opts?: ExecOptions): Promise<number>;
  flushdb(opts?: ExecOptions): Promise<string>;
  info(section?: string | null, opts?: ExecOptions): Promise<string>;
  publish(channel: string, message: string, opts?: ExecOptions): Promise<number>;
  subscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  unsubscribe(...channels: string[]): Promise<{ channels: string[]; count: number }>;
  psubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
  punsubscribe(...patterns: string[]): Promise<{ patterns: string[]; count: number }>;
}
export class RedRelayIORedis {
  client: RedRelayClient;
  constructor(opts?: string | RedRelayClientOptions | RedRelayClient, extraOpts?: RedRelayClientOptions);
  on(event: "connect" | "ready" | "close" | "error" | "notice" | "revoked" | "disconnected" | "message" | "pmessage" | string, listener: (...args: any[]) => void): this;
  once(event: "connect" | "ready" | "close" | "error" | "notice" | "revoked" | "disconnected" | "message" | "pmessage" | string, listener: (...args: any[]) => void): this;
  off(event: "connect" | "ready" | "close" | "error" | "notice" | "revoked" | "disconnected" | "message" | "pmessage" | string, listener: (...args: any[]) => void): this;
  removeListener(event: string, listener: (...args: any[]) => void): this;
  call(cmd: string, ...args: (string | number | (string | number)[])[]): Promise<any>;
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
  set(key: string, val: string | number, ...extra: (string | number)[]): Promise<string>;
  setex(key: string, sec: number, val: string | number): Promise<string>;
  psetex(key: string, ms: number, val: string | number): Promise<string>;
  setnx(key: string, val: string | number): Promise<number>;
  del(...keys: (string | string[])[]): Promise<number>;
  unlink(...keys: (string | string[])[]): Promise<number>;
  exists(...keys: (string | string[])[]): Promise<number>;
  expire(key: string, sec: number): Promise<number>;
  ttl(key: string): Promise<number>;
  pttl(key: string): Promise<number>;
  persist(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  incrby(key: string, amount: number): Promise<number>;
  decr(key: string): Promise<number>;
  mget(...keys: (string | string[])[]): Promise<(string | null)[]>;
  mset(...args: any[]): Promise<string>;
  hget(key: string, field: string): Promise<string | null>;
  hmget(key: string, ...fields: (string | string[])[]): Promise<(string | null)[]>;
  hset(key: string, fieldOrObj: any, val?: any): Promise<number>;
  hincrby(key: string, field: string, n: number): Promise<number>;
  hincrbyfloat(key: string, field: string, n: number): Promise<string>;
  hgetall(key: string): Promise<Record<string, string>>;
  hlen(key: string): Promise<number>;
  hdel(key: string, ...fields: (string | string[])[]): Promise<number>;
  lpush(key: string, ...vals: (string | number | (string | number)[])[]): Promise<number>;
  rpush(key: string, ...vals: (string | number | (string | number)[])[]): Promise<number>;
  lpop(key: string): Promise<string | null>;
  rpop(key: string): Promise<string | null>;
  llen(key: string): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  sadd(key: string, ...members: (string | number | (string | number)[])[]): Promise<number>;
  srem(key: string, ...members: (string | number | (string | number)[])[]): Promise<number>;
  scard(key: string): Promise<number>;
  sismember(key: string, member: string | number): Promise<number>;
  smembers(key: string): Promise<string[]>;
  zadd(key: string, ...args: (string | number)[]): Promise<number>;
  zrem(key: string, ...members: (string | number | (string | number)[])[]): Promise<number>;
  zcard(key: string): Promise<number>;
  zscore(key: string, member: string | number): Promise<string | null>;
  zrange(key: string, start: number, stop: number, ...rest: string[]): Promise<string[]>;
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
  set(key: string, val: string | number, opts?: ExecOptions): Promise<string>;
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
