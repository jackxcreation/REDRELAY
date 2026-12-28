package com.redrelay;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Pattern;

/**
 * RedRelay Java SDK (3.4.0). Java 17+, standard library only.
 *
 * <pre>{@code
 * try (RedRelay r = RedRelay.fromEnv()) {          // REDRELAY_URI env var
 *     System.out.println(r.ping());
 *     r.set("hello", "world");
 *     System.out.println(r.get("hello"));
 *     List<Object> results = r.pipeline(
 *             new Object[]{"INCR", "counter"},
 *             new Object[]{"GET", "hello"});
 * }
 * }</pre>
 *
 * Wire protocol matches redrelay-py: POST {base}/db/{db}
 * (or {base}/v1/{node}/db/{db}) with a JSON array body; pipelines POST to
 * .../pipeline with an array of arrays. No blind retries are performed:
 * a failed command throws {@link RedRelayException} exactly once, so callers
 * decide whether a retry is safe (use an idempotency key where supported).
 *
 * Results are plain Java values: String, Long, Double, Boolean,
 * List&lt;Object&gt;, Map&lt;String,Object&gt;, or null.
 */
public final class RedRelay implements AutoCloseable {
    public static final String VERSION = "3.4.0";
    public static final String USER_AGENT = "redrelay-java/" + VERSION;
    public static final long DEFAULT_TIMEOUT_MS = 10_000L;
    private static final Pattern RATE_LIMIT_429_RE = Pattern.compile("rate limit", Pattern.CASE_INSENSITIVE);

    /** Optional configuration for mesh routing, bootstrap rotation, and 429 jittered backoff. */
    public static final class Options {
        public List<String> bootstrapHubUrls = Collections.emptyList();
        public boolean retryOnRateLimit = true;
        public int maxRateLimitRetries = 3;
        public int rateLimitBaseMs = 75;
        public int rateLimitMaxMs = 2000;
        public String relayPolicy = "auto";
        public String region = "";
        public String country = "";
        public String continent = "";
        public boolean silent = false;

        public Options bootstrapHubUrls(List<String> urls) { this.bootstrapHubUrls = urls != null ? urls : Collections.emptyList(); return this; }
        public Options retryOnRateLimit(boolean v) { this.retryOnRateLimit = v; return this; }
        public Options maxRateLimitRetries(int v) { this.maxRateLimitRetries = v; return this; }
        public Options rateLimitBaseMs(int v) { this.rateLimitBaseMs = v; return this; }
        public Options rateLimitMaxMs(int v) { this.rateLimitMaxMs = v; return this; }
        public Options relayPolicy(String v) { this.relayPolicy = v; return this; }
        public Options region(String v) { this.region = v; return this; }
        public Options country(String v) { this.country = v; return this; }
        public Options continent(String v) { this.continent = v; return this; }
        public Options silent(boolean v) { this.silent = v; return this; }
    }

    /** Options for SET key value [EX seconds] [PX ms] [NX|XX]. */
    public static final class SetOptions {
        public Long ex;
        public Long px;
        public boolean nx;
        public boolean xx;

        public SetOptions ex(long seconds) { this.ex = seconds; return this; }
        public SetOptions px(long millis) { this.px = millis; return this; }
        public SetOptions nx() { this.nx = true; return this; }
        public SetOptions xx() { this.xx = true; return this; }
    }

    private final Uri config;
    private final Options options;
    private final List<String> bootstrapHubUrls;
    private volatile int hubUrlIndex = 0;
    private final HttpClient http;
    private volatile long timeoutMs;
    private volatile boolean closed;
    private volatile MeshClient meshClient;
    private volatile String activeTransportTier = "TIER4_HUB_HTTPS";

    public RedRelay(String uri) {
        this(Uri.parse(uri), new Options());
    }

    public RedRelay(String uri, Options options) {
        this(Uri.parse(uri), options);
    }

    public RedRelay(Uri config) {
        this(config, new Options());
    }

    public RedRelay(Uri config, Options options) {
        this.config = Objects.requireNonNull(config, "config");
        this.options = options != null ? options : new Options();
        List<String> urls = new ArrayList<>();
        urls.add(this.config.baseUrl().replaceAll("/+$", ""));
        if (this.options.bootstrapHubUrls != null) {
            for (String u : this.options.bootstrapHubUrls) {
                if (u != null && !u.trim().isEmpty()) {
                    String clean = u.trim().replaceAll("/+$", "");
                    if (!urls.contains(clean)) urls.add(clean);
                }
            }
        }
        this.bootstrapHubUrls = Collections.unmodifiableList(urls);
        this.timeoutMs = config.timeoutMs() > 0 ? config.timeoutMs() : DEFAULT_TIMEOUT_MS;
        this.http = HttpClient.newBuilder()
                .connectTimeout(Duration.ofMillis(this.timeoutMs))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build();
    }

    /** Create a client from the REDRELAY_URI environment variable. */
    public static RedRelay fromEnv() {
        return fromEnv("REDRELAY_URI");
    }

    public static RedRelay fromEnv(String envVar) {
        String uri = System.getenv(envVar);
        if (uri == null || uri.trim().isEmpty()) {
            throw new IllegalStateException(envVar + " environment variable is not set");
        }
        return new RedRelay(uri);
    }

    public Uri config() { return config; }

    public long timeoutMs() { return timeoutMs; }

    /** Set the per-request timeout (also sent as X-Timeout-Ms). Returns this. */
    public RedRelay setTimeout(long timeoutMs) {
        if (timeoutMs <= 0) throw new IllegalArgumentException("timeout must be positive");
        this.timeoutMs = timeoutMs;
        return this;
    }

    public RedRelay setTimeout(Duration timeout) {
        Objects.requireNonNull(timeout, "timeout");
        return setTimeout(timeout.toMillis());
    }

    public String activeTransportTier() {
        MeshClient mc = this.meshClient;
        return mc != null ? mc.activeTransportTier() : activeTransportTier;
    }

    public MeshClient meshClient() { return meshClient; }

    public synchronized MeshClient connectMesh(List<Map<String, Object>> rttProbes) {
        if (closed) throw new IllegalStateException("RedRelay client is closed");
        if (meshClient != null) meshClient.close();
        String path = config.commandPath();
        String nodeId = "";
        int db = 0;
        String[] segs = path.replaceAll("^/+", "").split("/");
        if (segs.length == 4 && "v1".equals(segs[0]) && "db".equals(segs[2])) {
            nodeId = segs[1];
            db = Integer.parseInt(segs[3]);
        } else if (segs.length == 2 && "db".equals(segs[0])) {
            db = Integer.parseInt(segs[1]);
        }
        MeshClient mc = new MeshClient(
                currentBaseUrl(), config.token(), nodeId, db,
                options.relayPolicy, options.region, options.country, options.continent,
                options.bootstrapHubUrls, options.silent);
        Map<String, Object> plan = mc.requestRoutePlan(rttProbes);
        mc.connectWithPlan(plan);
        this.meshClient = mc;
        this.activeTransportTier = mc.activeTransportTier();
        return mc;
    }

    public MeshClient connectMesh() {
        return connectMesh(Collections.emptyList());
    }

    private String currentBaseUrl() {
        return bootstrapHubUrls.get(hubUrlIndex % bootstrapHubUrls.size());
    }

    private void rotateHubUrl() {
        if (bootstrapHubUrls.size() > 1) {
            hubUrlIndex = (hubUrlIndex + 1) % bootstrapHubUrls.size();
        }
    }

    @Override
    public void close() {
        closed = true;
        if (meshClient != null) {
            meshClient.close();
            meshClient = null;
        }
    }

    // ------------------------------------------------------------------ core

    /** Run one command, e.g. cmd("SET", "key", "value"). */
    public Object cmd(Object... args) {
        return execute(false, false, null, Arrays.asList(args));
    }

    /** Run one command with an idempotency key (X-Idempotency-Key header). */
    public Object cmdIdempotent(String idempotencyKey, Object... args) {
        Objects.requireNonNull(idempotencyKey, "idempotencyKey");
        return execute(false, false, idempotencyKey, Arrays.asList(args));
    }

    /**
     * Run several commands in one pipeline round-trip.
     * Each command is an Object array, e.g. new Object[]{"GET", "key"}.
     * Returns one result per command, in order.
     */
    public List<Object> pipeline(Object[]... commands) {
        List<List<Object>> list = new ArrayList<>(commands.length);
        for (Object[] c : commands) list.add(Arrays.asList(c));
        return pipeline(list);
    }

    public List<Object> pipeline(List<? extends List<?>> commands) {
        return executePipeline(commands, false, null);
    }

    /**
     * Like pipeline, but sent with X-Redis-Atomic: true so the hub executes the
     * batch atomically (MULTI semantics) where supported.
     */
    public List<Object> multi(Object[]... commands) {
        List<List<Object>> list = new ArrayList<>(commands.length);
        for (Object[] c : commands) list.add(Arrays.asList(c));
        return multi(list);
    }

    public List<Object> multi(List<? extends List<?>> commands) {
        return executePipeline(commands, true, null);
    }

    /** Atomic pipeline with an idempotency key. */
    public List<Object> multiIdempotent(String idempotencyKey, List<? extends List<?>> commands) {
        Objects.requireNonNull(idempotencyKey, "idempotencyKey");
        return executePipeline(commands, true, idempotencyKey);
    }

    @SuppressWarnings("unchecked")
    private Object execute(boolean pipeline, boolean atomic, String idempotencyKey, Object body) {
        if (closed) throw new IllegalStateException("RedRelay client is closed");
        MeshClient mc = this.meshClient;
        if (mc != null && mc.isActive() && idempotencyKey == null && (!pipeline || (!atomic && ((List<?>) body).size() <= 500))) {
            try {
                if (pipeline) {
                    Map<String, Object> res = mc.sendPipelineAsync((List<? extends List<?>>) body, false, (int) timeoutMs).get();
                    return res.get("results");
                } else {
                    Map<String, Object> res = mc.sendCommandAsync((List<?>) body, (int) timeoutMs).get();
                    return res.get("result");
                }
            } catch (Exception ignored) {
                // Fall back seamlessly to HTTP/WSS Hub path
            }
        }

        int attempt = 0;
        int maxRetries = options.retryOnRateLimit ? Math.max(0, Math.min(10, options.maxRateLimitRetries)) : 0;
        while (true) {
            try {
                return executeOnce(pipeline, atomic, idempotencyKey, body);
            } catch (RedRelayException err) {
                boolean isTokenRateLimit = err.getStatus() == 429
                        && err.getMessage() != null
                        && RATE_LIMIT_429_RE.matcher(err.getMessage()).find();
                if (isTokenRateLimit && attempt < maxRetries) {
                    long jitter = ThreadLocalRandom.current().nextLong(Math.max(50, options.rateLimitBaseMs), 301);
                    long delayMs = Math.min(Math.max(200, options.rateLimitMaxMs), jitter * (1L << attempt));
                    attempt++;
                    try {
                        Thread.sleep(delayMs);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        throw new RedRelayException("RedRelay retry interrupted", 0, "INTERRUPTED", ie);
                    }
                    continue;
                }
                throw err;
            }
        }
    }

    private Object executeOnce(boolean pipeline, boolean atomic, String idempotencyKey, Object body) {
        String path = config.commandPath() + (pipeline ? "/pipeline" : "");
        String url = currentBaseUrl() + path;
        String json = Json.stringify(body);

        HttpRequest.Builder req = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofMillis(timeoutMs))
                .header("Authorization", "Bearer " + config.token())
                .header("Content-Type", "application/json")
                .header("User-Agent", USER_AGENT)
                .header("X-App-Name", config.app())
                .header("X-RedRelay-Consistency", config.consistency())
                .header("X-Timeout-Ms", String.valueOf(timeoutMs))
                .header("X-Redis-Atomic", atomic ? "true" : "false")
                .POST(HttpRequest.BodyPublishers.ofString(json, StandardCharsets.UTF_8));
        if (idempotencyKey != null) {
            req.header("X-Idempotency-Key", idempotencyKey);
        }

        HttpResponse<String> resp;
        try {
            // Single attempt only (except pre-execution 429 token rate limit): no blind retry of possibly-applied writes.
            resp = http.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException e) {
            rotateHubUrl();
            throw new RedRelayException("RedRelay request failed: " + e.getMessage(), 0, "NETWORK", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RedRelayException("RedRelay request interrupted", 0, "INTERRUPTED", e);
        }

        int status = resp.statusCode();
        String text = resp.body() == null ? "" : resp.body();
        Object parsed = null;
        if (!text.trim().isEmpty()) {
            try {
                parsed = Json.parse(text);
            } catch (IllegalArgumentException e) {
                throw new RedRelayException(
                        "RedRelay returned non-JSON response (HTTP " + status + ")", status, "BAD_RESPONSE", e);
            }
        }

        if (parsed instanceof Map) {
            Map<?, ?> map = (Map<?, ?>) parsed;
            Object ok = map.get("ok");
            if (status >= 200 && status < 300 && Boolean.TRUE.equals(ok)) {
                return pipeline ? map.get("results") : map.get("result");
            }
            Object error = map.get("error");
            Object code = map.get("code");
            String message = error != null ? String.valueOf(error)
                    : "RedRelay request failed (HTTP " + status + ")";
            throw new RedRelayException(message, status,
                    code != null ? String.valueOf(code) : "HTTP_" + status);
        }
        if (status >= 200 && status < 300) {
            // Tolerate a bare JSON result from older hubs.
            return parsed;
        }
        throw new RedRelayException("RedRelay request failed (HTTP " + status + ")", status, "HTTP_" + status);
    }

    @SuppressWarnings("unchecked")
    private List<Object> executePipeline(List<? extends List<?>> commands, boolean atomic, String idempotencyKey) {
        Objects.requireNonNull(commands, "commands");
        List<List<Object>> body = new ArrayList<>(commands.size());
        for (List<?> c : commands) {
            if (c == null || c.isEmpty()) throw new IllegalArgumentException("Pipeline command must not be empty");
            body.add(new ArrayList<>(c));
        }
        Object result = execute(true, atomic, idempotencyKey, body);
        if (result == null) return new ArrayList<>();
        if (result instanceof List) return (List<Object>) result;
        List<Object> single = new ArrayList<>();
        single.add(result);
        return single;
    }

    // --------------------------------------------------------------- helpers

    public String ping() {
        Object r = cmd("PING");
        return r == null ? null : String.valueOf(r);
    }

    public Object get(String key) { return cmd("GET", key); }

    public Object set(String key, Object value) { return cmd("SET", key, value); }

    /** SET with expiry in seconds (SET key value EX seconds). */
    public Object set(String key, Object value, long exSeconds) {
        return set(key, value, new SetOptions().ex(exSeconds));
    }

    /** SET with full EX/PX/NX/XX validation. */
    public Object set(String key, Object value, SetOptions opts) {
        if (opts == null) return cmd("SET", key, value);
        if (opts.nx && opts.xx) throw new IllegalArgumentException("set() nx and xx are mutually exclusive");
        if (opts.ex != null && opts.px != null) throw new IllegalArgumentException("set() ex and px are mutually exclusive");
        List<Object> args = new ArrayList<>();
        args.add("SET");
        args.add(key);
        args.add(value);
        if (opts.ex != null) {
            if (opts.ex <= 0) throw new IllegalArgumentException("set() ex must be positive");
            args.add("EX");
            args.add(opts.ex);
        }
        if (opts.px != null) {
            if (opts.px <= 0) throw new IllegalArgumentException("set() px must be positive");
            args.add("PX");
            args.add(opts.px);
        }
        if (opts.nx) args.add("NX");
        if (opts.xx) args.add("XX");
        return cmd(args.toArray());
    }

    public long del(String... keys) {
        if (keys == null || keys.length == 0) throw new IllegalArgumentException("del() requires at least one key");
        return toLong(cmd(prepend("DEL", keys)));
    }

    public long delete(String... keys) { return del(keys); }

    public boolean exists(String... keys) {
        Object[] args = prepend("EXISTS", keys);
        return toLong(cmd(args)) > 0;
    }

    public long expire(String key, long seconds) { return toLong(cmd("EXPIRE", key, seconds)); }

    public long ttl(String key) { return toLong(cmd("TTL", key)); }

    public long incr(String key) { return toLong(cmd("INCR", key)); }

    public long incrBy(String key, long delta) { return toLong(cmd("INCRBY", key, delta)); }

    public long decr(String key) { return toLong(cmd("DECR", key)); }

    public long decrBy(String key, long delta) { return toLong(cmd("DECRBY", key, delta)); }

    @SuppressWarnings("unchecked")
    public List<Object> mget(String... keys) {
        Object r = cmd(prepend("MGET", keys));
        if (r instanceof List) return (List<Object>) r;
        List<Object> out = new ArrayList<>();
        if (r != null) out.add(r);
        return out;
    }

    public Object mset(Map<String, ?> entries) {
        List<Object> args = new ArrayList<>();
        args.add("MSET");
        for (Map.Entry<String, ?> e : entries.entrySet()) {
            args.add(e.getKey());
            args.add(e.getValue());
        }
        return cmd(args.toArray());
    }

    /** MSET from alternating key, value, key, value... */
    public Object mset(Object... keyValues) {
        if (keyValues.length % 2 != 0) throw new IllegalArgumentException("mset needs key/value pairs");
        Object[] args = new Object[keyValues.length + 1];
        args[0] = "MSET";
        System.arraycopy(keyValues, 0, args, 1, keyValues.length);
        return cmd(args);
    }

    public long hset(String key, String field, Object value) {
        return toLong(cmd("HSET", key, field, value));
    }

    public long hset(String key, Map<String, ?> fields) {
        List<Object> args = new ArrayList<>();
        args.add("HSET");
        args.add(key);
        for (Map.Entry<String, ?> e : fields.entrySet()) {
            args.add(e.getKey());
            args.add(e.getValue());
        }
        return toLong(cmd(args.toArray()));
    }

    public Object hget(String key, String field) { return cmd("HGET", key, field); }

    public long hdel(String key, String... fields) {
        if (fields == null || fields.length == 0) throw new IllegalArgumentException("hdel() requires at least one field");
        return toLong(cmd(prependKey("HDEL", key, fields)));
    }

    /** HGETALL result as returned by the hub (list of field/value or map). */
    public Object hgetAll(String key) { return cmd("HGETALL", key); }

    public long lpush(String key, Object... values) { return toLong(cmd(prependKey("LPUSH", key, values))); }

    public long rpush(String key, Object... values) { return toLong(cmd(prependKey("RPUSH", key, values))); }

    public Object lpop(String key) { return cmd("LPOP", key); }

    public Object rpop(String key) { return cmd("RPOP", key); }

    @SuppressWarnings("unchecked")
    public List<Object> lrange(String key, long start, long stop) {
        Object r = cmd("LRANGE", key, start, stop);
        if (r instanceof List) return (List<Object>) r;
        List<Object> out = new ArrayList<>();
        if (r != null) out.add(r);
        return out;
    }

    public long sadd(String key, Object... members) { return toLong(cmd(prependKey("SADD", key, members))); }

    public long srem(String key, Object... members) {
        if (members == null || members.length == 0) throw new IllegalArgumentException("srem() requires at least one member");
        return toLong(cmd(prependKey("SREM", key, members)));
    }

    @SuppressWarnings("unchecked")
    public List<Object> smembers(String key) {
        Object r = cmd("SMEMBERS", key);
        if (r instanceof List) return (List<Object>) r;
        List<Object> out = new ArrayList<>();
        if (r != null) out.add(r);
        return out;
    }

    public long zadd(String key, double score, Object member) {
        return toLong(cmd("ZADD", key, score, member));
    }

    @SuppressWarnings("unchecked")
    public List<Object> zrange(String key, long start, long stop) {
        return zrange(key, start, stop, false);
    }

    @SuppressWarnings("unchecked")
    public List<Object> zrange(String key, long start, long stop, boolean withScores) {
        Object r = withScores
                ? cmd("ZRANGE", key, start, stop, "WITHSCORES")
                : cmd("ZRANGE", key, start, stop);
        if (r instanceof List) return (List<Object>) r;
        List<Object> out = new ArrayList<>();
        if (r != null) out.add(r);
        return out;
    }

    public long publish(String channel, Object message) {
        return toLong(cmd("PUBLISH", channel, message));
    }

    @SuppressWarnings("unchecked")
    public List<Object> keys(String pattern) {
        Object r = cmd("KEYS", pattern != null ? pattern : "*");
        if (r instanceof List) return (List<Object>) r;
        return r != null ? List.of(r) : Collections.emptyList();
    }

    public List<Object> keys() { return keys("*"); }

    public Object scan(long cursor) { return scan(cursor, null, null); }

    public Object scan(long cursor, String match, Integer count) {
        List<Object> args = new ArrayList<>();
        args.add("SCAN");
        args.add(cursor);
        if (match != null && !match.isEmpty()) { args.add("MATCH"); args.add(match); }
        if (count != null && count > 0) { args.add("COUNT"); args.add(count); }
        return cmd(args.toArray());
    }

    public Object subscribe(String... channels) {
        if (channels == null || channels.length == 0) throw new IllegalArgumentException("subscribe() requires at least one channel");
        return cmd(prepend("SUBSCRIBE", channels));
    }

    public long dbsize() { return toLong(cmd("DBSIZE")); }

    public Object flushdb() { return cmd("FLUSHDB"); }

    public Object info() { return cmd("INFO"); }

    public Object info(String section) {
        return (section != null && !section.isEmpty()) ? cmd("INFO", section) : cmd("INFO");
    }

    // ------------------------------------------------------------- async API

    public CompletableFuture<Object> cmdAsync(Object... args) {
        return CompletableFuture.supplyAsync(() -> cmd(args));
    }

    public CompletableFuture<List<Object>> pipelineAsync(List<? extends List<?>> commands) {
        return CompletableFuture.supplyAsync(() -> pipeline(commands));
    }

    public CompletableFuture<List<Object>> multiAsync(List<? extends List<?>> commands) {
        return CompletableFuture.supplyAsync(() -> multi(commands));
    }

    public CompletableFuture<String> pingAsync() { return CompletableFuture.supplyAsync(this::ping); }
    public CompletableFuture<Object> getAsync(String key) { return CompletableFuture.supplyAsync(() -> get(key)); }
    public CompletableFuture<Object> setAsync(String key, Object value) { return CompletableFuture.supplyAsync(() -> set(key, value)); }
    public CompletableFuture<Object> setAsync(String key, Object value, SetOptions opts) { return CompletableFuture.supplyAsync(() -> set(key, value, opts)); }
    public CompletableFuture<Long> delAsync(String... keys) { return CompletableFuture.supplyAsync(() -> del(keys)); }
    public CompletableFuture<Long> hdelAsync(String key, String... fields) { return CompletableFuture.supplyAsync(() -> hdel(key, fields)); }
    public CompletableFuture<Object> hgetAsync(String key, String field) { return CompletableFuture.supplyAsync(() -> hget(key, field)); }
    public CompletableFuture<Long> hsetAsync(String key, String field, Object value) { return CompletableFuture.supplyAsync(() -> hset(key, field, value)); }
    public CompletableFuture<Object> hgetAllAsync(String key) { return CompletableFuture.supplyAsync(() -> hgetAll(key)); }
    public CompletableFuture<Object> lpopAsync(String key) { return CompletableFuture.supplyAsync(() -> lpop(key)); }
    public CompletableFuture<Object> rpopAsync(String key) { return CompletableFuture.supplyAsync(() -> rpop(key)); }
    public CompletableFuture<Long> sremAsync(String key, Object... members) { return CompletableFuture.supplyAsync(() -> srem(key, members)); }
    public CompletableFuture<List<Object>> keysAsync(String pattern) { return CompletableFuture.supplyAsync(() -> keys(pattern)); }
    public CompletableFuture<Object> scanAsync(long cursor, String match, Integer count) { return CompletableFuture.supplyAsync(() -> scan(cursor, match, count)); }
    public CompletableFuture<Long> dbsizeAsync() { return CompletableFuture.supplyAsync(this::dbsize); }
    public CompletableFuture<Object> flushdbAsync() { return CompletableFuture.supplyAsync(this::flushdb); }
    public CompletableFuture<Object> infoAsync() { return CompletableFuture.supplyAsync(() -> info()); }

    // ----------------------------------------------------------------- utils

    private static Object[] prepend(String command, String[] rest) {
        Object[] args = new Object[rest.length + 1];
        args[0] = command;
        System.arraycopy(rest, 0, args, 1, rest.length);
        return args;
    }

    private static Object[] prependKey(String command, String key, Object[] values) {
        Object[] args = new Object[values.length + 2];
        args[0] = command;
        args[1] = key;
        System.arraycopy(values, 0, args, 2, values.length);
        return args;
    }

    private static long toLong(Object r) {
        if (r == null) return 0L;
        if (r instanceof Number) return ((Number) r).longValue();
        if (r instanceof Boolean) return (Boolean) r ? 1L : 0L;
        try {
            return Long.parseLong(String.valueOf(r).trim());
        } catch (NumberFormatException e) {
            return (long) Double.parseDouble(String.valueOf(r).trim());
        }
    }

    @Override
    public String toString() {
        return "RedRelay[" + config.masked() + "]";
    }
}
