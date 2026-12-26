package com.redrelay;

import java.util.Arrays;
import java.util.List;
import java.util.Map;

/**
 * Plain main-based assertions (no JUnit dependency).
 * Run: javac -d out $(find src -name '*.java') && java -cp out com.redrelay.UriTest
 */
public final class UriTest {
    private static int passed = 0;

    public static void main(String[] args) {
        // Default hub + defaults
        Uri u = Uri.parse("redrelay://secret-token@/0");
        check("default host", u.host().equals("redrelay.onrender.com"));
        check("default https", u.scheme().equals("https"));
        check("default base", u.baseUrl().equals("https://redrelay.onrender.com"));
        check("db 0", u.db() == 0);
        check("strong default", u.consistency().equals("strong"));
        check("command path", u.commandPath().equals("/db/0"));

        // Remote host, node/app/consistency, db bounds
        Uri r = Uri.parse("redrelay://tok@hub.example.com:8443/31?node=node-1&app=myapp&consistency=fast");
        check("remote https", r.scheme().equals("https"));
        check("remote port", r.port() == 8443);
        check("db 31", r.db() == 31);
        check("node path", r.commandPath().equals("/v1/node-1/db/31"));
        check("app", r.app().equals("myapp"));
        check("fast", r.consistency().equals("fast"));

        // Localhost may use http
        Uri local = Uri.parse("redrelay://tok@localhost:3000/2");
        check("localhost http", local.scheme().equals("http"));
        check("localhost base", local.baseUrl().equals("http://localhost:3000"));
        check("127 http", Uri.parse("redrelay://tok@127.0.0.1:3000/0").scheme().equals("http"));

        // Remote http only with insecure=1 / explicit scheme validation
        check("insecure http", Uri.parse("redrelay://tok@hub.example.com/0?insecure=1").scheme().equals("http"));
        expectFail("remote http rejected", () -> Uri.parse("redrelay://tok@hub.example.com/0?scheme=http"));
        check("remote https explicit", Uri.parse("redrelay://tok@hub.example.com/0?scheme=https").scheme().equals("https"));

        // Validation failures
        expectFail("db 32 rejected", () -> Uri.parse("redrelay://tok@hub.example.com/32"));
        expectFail("db -1 rejected", () -> Uri.parse("redrelay://tok@hub.example.com/-1"));
        expectFail("bad consistency", () -> Uri.parse("redrelay://tok@hub.example.com/0?consistency=eventual"));
        expectFail("missing token", () -> Uri.parse("redrelay://hub.example.com/0"));
        expectFail("empty token", () -> Uri.parse("redrelay://@hub.example.com/0"));
        expectFail("bad scheme prefix", () -> Uri.parse("redis://tok@hub.example.com/0"));
        expectFail("bad port", () -> Uri.parse("redrelay://tok@hub.example.com:99999/0"));

        // Masking never leaks the token
        Uri m = Uri.parse("redrelay://super-secret@hub.example.com/3?node=n1");
        check("masked hides token", !m.masked().contains("super-secret") && m.masked().contains("***"));
        check("toString hides token", !m.toString().contains("super-secret"));

        // Percent-encoded token round-trips
        check("encoded token", Uri.parse("redrelay://a%40b%3Ac@hub.example.com/0").token().equals("a@b:c"));

        // Timeout param
        check("timeout_ms", Uri.parse("redrelay://tok@hub.example.com/0?timeout_ms=2500").timeoutMs() == 2500L);

        // JSON writer/parser round-trip
        String json = Json.stringify(Arrays.asList("SET", "k", "v\"x\ny", 42L, 1.5d, true, null));
        Object parsed = Json.parse(json);
        check("json is list", parsed instanceof List);
        List<?> list = (List<?>) parsed;
        check("json string escape", "v\"x\ny".equals(list.get(2)));
        check("json long", Long.valueOf(42L).equals(list.get(3)));
        check("json double", Double.valueOf(1.5d).equals(list.get(4)));
        check("json null", list.get(6) == null);

        Object resp = Json.parse("{\"ok\":true,\"result\":[\"a\",1]}");
        check("json object", resp instanceof Map && Boolean.TRUE.equals(((Map<?, ?>) resp).get("ok")));
        check("json unicode", "A".equals(Json.parse("\"\\u0041\"")));

        // Exception carries status + code
        RedRelayException ex = new RedRelayException("nope", 401, "UNAUTHORIZED");
        check("exception status", ex.getStatus() == 401);
        check("exception code", "UNAUTHORIZED".equals(ex.getCode()));

        System.out.println("UriTest: " + passed + " checks passed");
    }

    private static void check(String name, boolean condition) {
        if (!condition) throw new AssertionError("FAILED: " + name);
        passed++;
    }

    private static void expectFail(String name, Runnable r) {
        try {
            r.run();
        } catch (IllegalArgumentException expected) {
            passed++;
            return;
        }
        throw new AssertionError("FAILED (expected IllegalArgumentException): " + name);
    }
}
