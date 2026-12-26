import com.redrelay.RedRelay;
import com.redrelay.RedRelayException;

import java.util.List;

/**
 * Quickstart example. Set REDRELAY_URI first, e.g.
 *   REDRELAY_URI=redrelay://<token>@redrelay.onrender.com/0?app=example
 * Compile/run against the built jar or classes:
 *   javac -cp ../target/classes Example.java && java -cp .:../target/classes Example
 */
public final class Example {
    public static void main(String[] args) {
        try (RedRelay r = RedRelay.fromEnv()) {
            System.out.println("PING -> " + r.ping());

            r.set("hello", "world");
            System.out.println("GET hello -> " + r.get("hello"));

            System.out.println("INCR counter -> " + r.incr("counter"));

            List<Object> results = r.pipeline(
                    new Object[]{"SET", "greeting", "namaste"},
                    new Object[]{"GET", "greeting"},
                    new Object[]{"TTL", "greeting"});
            System.out.println("pipeline -> " + results);

            List<Object> atomic = r.multi(
                    new Object[]{"INCRBY", "counter", 10},
                    new Object[]{"GET", "counter"});
            System.out.println("multi -> " + atomic);
        } catch (RedRelayException e) {
            System.err.println("RedRelay error status=" + e.getStatus()
                    + " code=" + e.getCode() + ": " + e.getMessage());
            System.exit(1);
        }
    }
}
