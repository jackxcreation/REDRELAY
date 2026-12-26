package com.redrelay;

import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Parsed RedRelay connection URI.
 *
 * <pre>
 * redrelay://&lt;token&gt;@&lt;host&gt;[:port]/&lt;db 0-31&gt;?node=&amp;app=&amp;consistency=strong|fast
 * </pre>
 *
 * Rules (matching redrelay-py):
 * <ul>
 *   <li>Empty host (or {@code default}) uses the default hub https://redrelay.onrender.com</li>
 *   <li>Remote hosts always use HTTPS. Plain HTTP is allowed only for
 *       localhost / 127.0.0.1 / ::1, or when {@code insecure=1} is set explicitly.</li>
 *   <li>{@code scheme=http|https} may be given explicitly and is validated the same way.</li>
 *   <li>db defaults to 0 and must be 0-31. consistency defaults to {@code strong}.</li>
 *   <li>{@code timeout_ms} (or {@code timeout}) optionally sets the request timeout.</li>
 * </ul>
 * toString() / masked() never expose the token.
 */
public final class Uri {
    public static final String DEFAULT_HOST = "redrelay.onrender.com";
    public static final String DEFAULT_APP = "redrelay-java";

    private final String token;
    private final String scheme;
    private final String host;
    private final int port; // -1 = default for scheme
    private final int db;
    private final String node; // nullable
    private final String app;
    private final String consistency;
    private final boolean insecure;
    private final long timeoutMs; // 0 = unset

    private Uri(String token, String scheme, String host, int port, int db,
                String node, String app, String consistency, boolean insecure, long timeoutMs) {
        this.token = token;
        this.scheme = scheme;
        this.host = host;
        this.port = port;
        this.db = db;
        this.node = node;
        this.app = app;
        this.consistency = consistency;
        this.insecure = insecure;
        this.timeoutMs = timeoutMs;
    }

    public static Uri parse(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            throw new IllegalArgumentException("RedRelay URI is empty");
        }
        String s = raw.trim();
        String prefix = "redrelay://";
        if (!s.regionMatches(true, 0, prefix, 0, prefix.length())) {
            throw new IllegalArgumentException("RedRelay URI must start with redrelay://");
        }
        String rest = s.substring(prefix.length());

        String query = "";
        int q = rest.indexOf('?');
        if (q >= 0) {
            query = rest.substring(q + 1);
            rest = rest.substring(0, q);
        }
        Map<String, String> params = parseQuery(query);

        String path = "";
        int slash = rest.indexOf('/');
        String authority = rest;
        if (slash >= 0) {
            authority = rest.substring(0, slash);
            path = rest.substring(slash + 1);
        }

        int at = authority.lastIndexOf('@');
        if (at < 0) {
            throw new IllegalArgumentException("RedRelay URI must contain a token: redrelay://<token>@<host>/<db>");
        }
        String token = decode(authority.substring(0, at));
        if (token.isEmpty()) {
            throw new IllegalArgumentException("RedRelay URI token is empty");
        }
        String hostPort = authority.substring(at + 1);

        String host;
        int port = -1;
        if (hostPort.startsWith("[")) { // IPv6 literal [::1]:port
            int close = hostPort.indexOf(']');
            if (close < 0) throw new IllegalArgumentException("Invalid IPv6 host in RedRelay URI");
            host = hostPort.substring(1, close);
            String tail = hostPort.substring(close + 1);
            if (tail.startsWith(":")) port = parsePort(tail.substring(1));
            else if (!tail.isEmpty()) throw new IllegalArgumentException("Invalid host in RedRelay URI");
        } else {
            int colon = hostPort.lastIndexOf(':');
            if (colon >= 0) {
                host = hostPort.substring(0, colon);
                port = parsePort(hostPort.substring(colon + 1));
            } else {
                host = hostPort;
            }
        }
        host = decode(host).trim().toLowerCase();
        if (host.isEmpty() || host.equals("default")) {
            host = DEFAULT_HOST;
            if (port == -1) {
                // default hub, https default port
            }
        }
        if (host.contains(" ") || host.contains("/")) {
            throw new IllegalArgumentException("Invalid host in RedRelay URI: " + host);
        }

        int db = 0;
        String dbPart = path.trim();
        if (dbPart.endsWith("/")) dbPart = dbPart.substring(0, dbPart.length() - 1);
        if (!dbPart.isEmpty()) {
            if (dbPart.contains("/")) {
                throw new IllegalArgumentException("RedRelay URI path must be /<db> only");
            }
            try {
                db = Integer.parseInt(dbPart);
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("RedRelay db must be an integer 0-31: " + dbPart);
            }
            if (db < 0 || db > 31) {
                throw new IllegalArgumentException("RedRelay db must be 0-31, got " + db);
            }
        }

        String node = emptyToNull(params.get("node"));
        String app = emptyToNull(params.get("app"));
        if (app == null) app = DEFAULT_APP;

        String consistency = params.getOrDefault("consistency", "strong").trim().toLowerCase();
        if (!consistency.equals("strong") && !consistency.equals("fast")) {
            throw new IllegalArgumentException("consistency must be strong or fast, got: " + consistency);
        }

        boolean insecure = isTruthy(params.get("insecure"));
        boolean local = isLocalhost(host);
        String schemeParam = emptyToNull(params.get("scheme"));
        String scheme;
        if (schemeParam != null) {
            scheme = schemeParam.trim().toLowerCase();
            if (!scheme.equals("http") && !scheme.equals("https")) {
                throw new IllegalArgumentException("scheme must be http or https, got: " + scheme);
            }
            if (scheme.equals("http") && !local && !insecure) {
                throw new IllegalArgumentException(
                        "Plain http is only allowed for localhost; use https for remote hosts or set insecure=1 explicitly");
            }
        } else if (local) {
            scheme = "http";
        } else if (insecure) {
            scheme = "http";
        } else {
            scheme = "https";
        }

        long timeoutMs = 0;
        String timeoutRaw = params.containsKey("timeout_ms") ? params.get("timeout_ms") : params.get("timeout");
        if (timeoutRaw != null && !timeoutRaw.trim().isEmpty()) {
            try {
                timeoutMs = Long.parseLong(timeoutRaw.trim());
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("timeout_ms must be an integer: " + timeoutRaw);
            }
            if (timeoutMs <= 0) throw new IllegalArgumentException("timeout_ms must be positive");
        }

        return new Uri(token, scheme, host, port, db, node, app, consistency, insecure, timeoutMs);
    }

    private static int parsePort(String raw) {
        try {
            int p = Integer.parseInt(raw.trim());
            if (p < 1 || p > 65535) throw new IllegalArgumentException("Port out of range: " + p);
            return p;
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("Invalid port in RedRelay URI: " + raw);
        }
    }

    static boolean isLocalhost(String host) {
        return host.equals("localhost") || host.equals("127.0.0.1") || host.equals("::1");
    }

    private static boolean isTruthy(String v) {
        if (v == null) return false;
        String t = v.trim().toLowerCase();
        return t.equals("1") || t.equals("true") || t.equals("yes");
    }

    private static String emptyToNull(String v) {
        if (v == null) return null;
        String t = v.trim();
        return t.isEmpty() ? null : t;
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> params = new LinkedHashMap<>();
        if (query == null || query.isEmpty()) return params;
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            if (eq < 0) {
                params.put(decode(pair), "");
            } else {
                params.put(decode(pair.substring(0, eq)), decode(pair.substring(eq + 1)));
            }
        }
        return params;
    }

    private static String decode(String s) {
        try {
            return URLDecoder.decode(s, StandardCharsets.UTF_8.name());
        } catch (UnsupportedEncodingException e) {
            return s; // UTF-8 is always available
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Invalid percent-encoding in RedRelay URI");
        }
    }

    /** Percent-encode a single path segment (e.g. node id). */
    static String encodeSegment(String s) {
        StringBuilder out = new StringBuilder();
        for (byte b : s.getBytes(StandardCharsets.UTF_8)) {
            int c = b & 0xff;
            boolean unreserved = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                    || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' || c == '~';
            if (unreserved) out.append((char) c);
            else out.append(String.format("%%%02X", c));
        }
        return out.toString();
    }

    public String token() { return token; }
    public String scheme() { return scheme; }
    public String host() { return host; }
    public int port() { return port; }
    public int db() { return db; }
    public String node() { return node; }
    public String app() { return app; }
    public String consistency() { return consistency; }
    public boolean insecure() { return insecure; }
    public long timeoutMs() { return timeoutMs; }

    /** Hub base URL without trailing slash, e.g. https://redrelay.onrender.com */
    public String baseUrl() {
        StringBuilder out = new StringBuilder();
        out.append(scheme).append("://");
        if (host.contains(":")) out.append('[').append(host).append(']');
        else out.append(host);
        if (port != -1) out.append(':').append(port);
        return out.toString();
    }

    /** Command endpoint path: /db/{db} or /v1/{node}/db/{db} */
    public String commandPath() {
        if (node != null) return "/v1/" + encodeSegment(node) + "/db/" + db;
        return "/db/" + db;
    }

    /** URI with the token masked; safe for logs. */
    public String masked() {
        StringBuilder out = new StringBuilder("redrelay://***@");
        if (host.contains(":")) out.append('[').append(host).append(']');
        else out.append(host);
        if (port != -1) out.append(':').append(port);
        out.append('/').append(db);
        StringBuilder q = new StringBuilder();
        if (node != null) q.append("node=").append(node);
        if (app != null && !app.equals(DEFAULT_APP)) {
            if (q.length() > 0) q.append('&');
            q.append("app=").append(app);
        }
        if (q.length() > 0) q.append('&');
        q.append("consistency=").append(consistency);
        if (insecure) q.append("&insecure=1");
        out.append('?').append(q);
        return out.toString();
    }

    @Override
    public String toString() { return masked(); }
}
