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
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * RedRelay Java SDK (BETA, 0.1.0-beta). Java 11+, standard library only.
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
    public static final String VERSION = "0.1.0-beta";
    public static final String USER_AGENT = "redrelay-java/" + VERSION;
    public static final long DEFAULT_TIMEOUT_MS = 10_000L;

    private final Uri config;
    private final HttpClient http;
    private volatile long timeoutMs;
    private volatile boolean closed;

    public RedRelay(String uri) {
        this(Uri.parse(uri));
    }

    public RedRelay(Uri config) {
        this.config = Objects.requireNonNull(config, "config");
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

    @Override
    public void close() {
        // java.net.http.HttpClient has no close() before Java 21; mark closed
        // so further commands fail fast instead of silently reusing the client.
        closed = true;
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

    private Object execute(boolean pipeline, boolean atomic, String idempotencyKey, Object body) {
        if (closed) throw new IllegalStateException("RedRelay client is closed");
        String path = config.commandPath() + (pipeline ? "/pipeline" : "");
        String url = config.baseUrl() + path;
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
            // Single attempt only: no blind retry of possibly-applied writes.
            resp = http.send(req.build(), HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        } catch (IOException e) {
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
        return cmd("SET", key, value, "EX", exSeconds);
    }

    public long del(String... keys) {
        Object[] args = prepend("DEL", keys);
        return toLong(cmd(args));
    }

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

    /** HGETALL result as returned by the hub (list of field/value or map). */
    public Object hgetAll(String key) { return cmd("HGETALL", key); }

    public long lpush(String key, Object... values) { return toLong(cmd(prependKey("LPUSH", key, values))); }

    public long rpush(String key, Object... values) { return toLong(cmd(prependKey("RPUSH", key, values))); }

    @SuppressWarnings("unchecked")
    public List<Object> lrange(String key, long start, long stop) {
        Object r = cmd("LRANGE", key, start, stop);
        if (r instanceof List) return (List<Object>) r;
        List<Object> out = new ArrayList<>();
        if (r != null) out.add(r);
        return out;
    }

    public long sadd(String key, Object... members) { return toLong(cmd(prependKey("SADD", key, members))); }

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
