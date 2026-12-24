package com.redrelay.android

import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.redis.EmbeddedRedisServer
import com.redrelay.android.redis.RespClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.File
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Pub/Sub (gap 5) and blocking list pops (gap 6) against the embedded
 * Kotlin engine. Push frames and blocked replies cannot be read through
 * RespClient.call (one request -> one reply), so subscribers/blockers use
 * a minimal raw RESP socket; publishers/pushers use RespClient.
 */
class EmbeddedRedisPubSubBlockingTest {

    private class RawRedis(port: Int, password: String) : Closeable {
        private val socket = Socket("127.0.0.1", port).apply {
            tcpNoDelay = true
            soTimeout = 5_000
        }
        private val inp = BufferedInputStream(socket.getInputStream())
        private val out = BufferedOutputStream(socket.getOutputStream())

        init {
            assertEquals("OK", call("AUTH", password))
        }

        fun send(vararg args: String) {
            out.write("*${args.size}\r\n".toByteArray(Charsets.US_ASCII))
            for (a in args) {
                val b = a.toByteArray(Charsets.UTF_8)
                out.write("$${b.size}\r\n".toByteArray(Charsets.US_ASCII))
                out.write(b)
                out.write("\r\n".toByteArray(Charsets.US_ASCII))
            }
            out.flush()
        }

        fun call(vararg args: String): Any? {
            send(*args)
            return readReply()
        }

        /** Next frame on the wire, e.g. a Pub/Sub push message. */
        fun readReply(): Any? {
            val prefix = inp.read()
            if (prefix == -1) throw EOFException("server closed connection")
            return when (prefix.toChar()) {
                '+' -> readLine()
                '-' -> throw RuntimeException(readLine())
                ':' -> readLine().toLong()
                '$' -> {
                    val len = readLine().toInt()
                    if (len < 0) null else {
                        val buf = ByteArray(len)
                        var off = 0
                        while (off < len) {
                            val r = inp.read(buf, off, len - off)
                            if (r == -1) throw EOFException("truncated bulk string")
                            off += r
                        }
                        inp.read(); inp.read()
                        String(buf, Charsets.UTF_8)
                    }
                }
                '*' -> {
                    val count = readLine().toInt()
                    if (count < 0) null else List(count) { readReply() }
                }
                else -> throw RuntimeException("bad RESP prefix ${prefix.toChar()}")
            }
        }

        private fun readLine(): String {
            val sb = StringBuilder()
            while (true) {
                val b = inp.read()
                if (b == -1) throw EOFException("EOF in RESP line")
                if (b == '\r'.code) {
                    inp.read()
                    return sb.toString()
                }
                sb.append(b.toChar())
            }
        }

        override fun close() {
            try { socket.close() } catch (_: Exception) {}
        }
    }

    private fun withServer(block: (port: Int, cfg: RedRelayConfig) -> Unit) {
        val port = ServerSocket(0).use { it.localPort }
        val tmpStore = File.createTempFile("rr_pubsub_", ".json").apply { deleteOnExit() }
        val cfg = RedRelayConfig(redisPort = port, redisPassword = "test_secret_password", writeFenced = false)
        val server = EmbeddedRedisServer(tmpStore) { cfg }
        server.start(port)
        try {
            block(port, cfg)
        } finally {
            server.stop()
        }
    }

    private fun assertErrorContains(expected: String, block: () -> Any?) {
        try {
            block()
            fail("expected error containing '$expected'")
        } catch (e: RuntimeException) {
            assertTrue("error '${e.message}' should contain '$expected'", e.message?.contains(expected) == true)
        }
    }

    @Test
    fun subscribePublishDeliveryUnsubscribeAndIntrospection() = withServer { port, cfg ->
        RawRedis(port, cfg.redisPassword).use { sub ->
            RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { pub ->
                assertEquals(listOf("subscribe", "news", 1L), sub.call("SUBSCRIBE", "news"))
                // Re-subscribing the same channel acks again, count unchanged.
                assertEquals(listOf("subscribe", "news", 1L), sub.call("SUBSCRIBE", "news"))

                assertEquals(1L, pub.call("PUBLISH", "news", "hello"))
                assertEquals(listOf("message", "news", "hello"), sub.readReply())

                assertEquals(listOf("news"), pub.call("PUBSUB", "CHANNELS"))
                assertEquals(listOf("news"), pub.call("PUBSUB", "CHANNELS", "n*"))
                assertEquals(emptyList<String>(), pub.call("PUBSUB", "CHANNELS", "sports*"))
                assertEquals(listOf("news", 1L, "other", 0L), pub.call("PUBSUB", "NUMSUB", "news", "other"))
                assertEquals(0L, pub.call("PUBSUB", "NUMPAT"))

                assertEquals(listOf("unsubscribe", "news", 0L), sub.call("UNSUBSCRIBE", "news"))
                assertEquals(0L, pub.call("PUBLISH", "news", "nobody-listening"))
                // Unsubscribe-all with nothing subscribed: nil channel frame.
                assertEquals(listOf("unsubscribe", null, 0L), sub.call("UNSUBSCRIBE"))
                assertEquals(emptyList<String>(), pub.call("PUBSUB", "CHANNELS"))
            }
        }
    }

    @Test
    fun patternSubscribeDeliversPmessageAndCountsBoth() = withServer { port, cfg ->
        RawRedis(port, cfg.redisPassword).use { sub ->
            RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { pub ->
                assertEquals(listOf("psubscribe", "news.*", 1L), sub.call("PSUBSCRIBE", "news.*"))
                assertEquals(listOf("subscribe", "news.tech", 2L), sub.call("SUBSCRIBE", "news.tech"))

                // Direct + pattern subscription both fire: count 2, both frames.
                assertEquals(2L, pub.call("PUBLISH", "news.tech", "hi"))
                val frames = setOf(sub.readReply(), sub.readReply())
                assertEquals(
                    setOf(
                        listOf("message", "news.tech", "hi"),
                        listOf("pmessage", "news.*", "news.tech", "hi")
                    ),
                    frames
                )

                // Pattern-only match.
                assertEquals(1L, pub.call("PUBLISH", "news.sport", "goal"))
                assertEquals(listOf("pmessage", "news.*", "news.sport", "goal"), sub.readReply())
                // Glob must not match across the literal dot boundary text.
                assertEquals(0L, pub.call("PUBLISH", "newsflash", "nope"))

                assertEquals(1L, pub.call("PUBSUB", "NUMPAT"))
                assertEquals(listOf("news.tech"), pub.call("PUBSUB", "CHANNELS"))

                assertEquals(listOf("punsubscribe", "news.*", 1L), sub.call("PUNSUBSCRIBE", "news.*"))
                assertEquals(0L, pub.call("PUBSUB", "NUMPAT"))
                assertEquals(listOf("unsubscribe", "news.tech", 0L), sub.call("UNSUBSCRIBE"))
            }
        }
    }

    @Test
    fun subscribedModeRestrictionsPingAndReset() = withServer { port, cfg ->
        RawRedis(port, cfg.redisPassword).use { sub ->
            assertEquals(listOf("subscribe", "c", 1L), sub.call("SUBSCRIBE", "c"))
            assertErrorContains("only (P|S)SUBSCRIBE") { sub.call("GET", "k") }
            assertErrorContains("only (P|S)SUBSCRIBE") { sub.call("SET", "k", "v") }
            assertEquals(listOf("pong", ""), sub.call("PING"))
            assertEquals(listOf("pong", "hi"), sub.call("PING", "hi"))

            // RESET drops subscriptions and AUTH, like a fresh connection.
            assertEquals("RESET", sub.call("RESET"))
            assertErrorContains("NOAUTH") { sub.call("SET", "k", "v") }
            assertEquals("OK", sub.call("AUTH", cfg.redisPassword))
            assertEquals("OK", sub.call("SET", "k", "v"))
            assertEquals("v", sub.call("GET", "k"))
        }
    }

    @Test
    fun disconnectCleansUpSubscriptions() = withServer { port, cfg ->
        RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { pub ->
            val sub = RawRedis(port, cfg.redisPassword)
            assertEquals(listOf("subscribe", "gone", 1L), sub.call("SUBSCRIBE", "gone"))
            assertEquals(listOf("gone", 1L), pub.call("PUBSUB", "NUMSUB", "gone"))
            sub.close()

            val deadline = System.currentTimeMillis() + 3_000
            var count = -1L
            while (System.currentTimeMillis() < deadline) {
                @Suppress("UNCHECKED_CAST")
                val res = pub.call("PUBSUB", "NUMSUB", "gone") as List<Any?>
                count = res[1] as Long
                if (count == 0L) break
                Thread.sleep(50)
            }
            assertEquals(0L, count)
            assertEquals(0L, pub.call("PUBLISH", "gone", "x"))
        }
    }

    @Test
    fun blpopImmediateMultiKeyTimeoutAndErrors() = withServer { port, cfg ->
        RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { cli ->
            RawRedis(port, cfg.redisPassword).use { raw ->
                cli.call("RPUSH", "q", "a", "b")
                assertEquals(listOf("q", "a"), raw.call("BLPOP", "q", "0"))
                assertEquals(listOf("q", "b"), raw.call("BRPOP", "q", "0"))

                // Multi-key: first non-empty key wins, in argument order.
                cli.call("RPUSH", "q2", "x")
                assertEquals(listOf("q2", "x"), raw.call("BLPOP", "empty1", "q2", "0"))

                // Fractional timeout returns the nil array after ~timeout.
                val t0 = System.currentTimeMillis()
                assertNull(raw.call("BLPOP", "empty1", "0.2"))
                val elapsed = System.currentTimeMillis() - t0
                assertTrue("timeout too early: ${elapsed}ms", elapsed >= 150)
                assertTrue("timeout too late: ${elapsed}ms", elapsed < 3_000)

                cli.call("SET", "s", "v")
                assertErrorContains("WRONGTYPE") { raw.call("BLPOP", "s", "0") }
                assertErrorContains("timeout is negative") { raw.call("BLPOP", "q", "-1") }
                assertErrorContains("timeout is not a float") { raw.call("BLPOP", "q", "abc") }
            }
        }
    }

    @Test
    fun blpopWakeupByPushBrpopOrderAndBlmove() = withServer { port, cfg ->
        RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { cli ->
            val pool = Executors.newSingleThreadExecutor()
            try {
                val blocked = pool.submit<Any?> {
                    RawRedis(port, cfg.redisPassword).use { it.call("BLPOP", "jobs", "5") }
                }
                Thread.sleep(300) // let the waiter park
                // Other clients are not blocked while BLPOP waits.
                assertEquals("PONG", cli.call("PING"))
                // Length reply is the post-push length, before the waiter pops.
                assertEquals(1L, cli.call("RPUSH", "jobs", "job1"))
                assertEquals(listOf("jobs", "job1"), blocked.get(5, TimeUnit.SECONDS))
            } finally {
                pool.shutdownNow()
            }

            RawRedis(port, cfg.redisPassword).use { raw ->
                cli.call("RPUSH", "r", "1", "2", "3")
                assertEquals(listOf("r", "3"), raw.call("BRPOP", "r", "0"))
                assertEquals(listOf("r", "1"), raw.call("BLPOP", "r", "0"))
                assertEquals(listOf("2"), cli.call("LRANGE", "r", "0", "-1"))

                cli.call("RPUSH", "src", "a", "b")
                assertEquals("a", raw.call("BLMOVE", "src", "dst", "LEFT", "RIGHT", "0"))
                assertEquals(listOf("a"), cli.call("LRANGE", "dst", "0", "-1"))
                assertEquals("b", cli.call("LMOVE", "src", "dst", "RIGHT", "LEFT"))
                assertEquals(listOf("b", "a"), cli.call("LRANGE", "dst", "0", "-1"))
                // BLMOVE timeout: nil bulk string, not nil array.
                assertNull(raw.call("BLMOVE", "src", "dst", "LEFT", "RIGHT", "0.2"))
                assertNull(cli.call("LMOVE", "missing", "dst", "LEFT", "RIGHT"))
            }
        }
    }

    @Test
    fun blockingWaitersAreServedFifoPerKey() = withServer { port, cfg ->
        RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { cli ->
            val pool = Executors.newFixedThreadPool(2)
            try {
                val first = pool.submit<Any?> {
                    RawRedis(port, cfg.redisPassword).use { it.call("BLPOP", "fifo", "5") }
                }
                Thread.sleep(300) // first waiter queues ahead
                val second = pool.submit<Any?> {
                    RawRedis(port, cfg.redisPassword).use { it.call("BLPOP", "fifo", "5") }
                }
                Thread.sleep(300)
                cli.call("RPUSH", "fifo", "one")
                assertEquals(listOf("fifo", "one"), first.get(5, TimeUnit.SECONDS))
                assertFalse("second waiter must still be blocked", second.isDone)
                cli.call("RPUSH", "fifo", "two")
                assertEquals(listOf("fifo", "two"), second.get(5, TimeUnit.SECONDS))
            } finally {
                pool.shutdownNow()
            }
        }
    }

    @Test
    fun guardClassifiesPubSubAndBlockingCommands() {
        assertTrue(CommandSecurityGuard.isCommandAllowed("PUBLISH", "readwrite", false))
        assertFalse(CommandSecurityGuard.isCommandAllowed("PUBLISH", "readonly", false))
        assertTrue(CommandSecurityGuard.isCommandAllowed("BLPOP", "readwrite", false))
        assertFalse(CommandSecurityGuard.isCommandAllowed("BLPOP", "readonly", false))
        assertTrue(CommandSecurityGuard.isCommandAllowed("LMOVE", "readwrite", false))
        assertTrue(CommandSecurityGuard.isCommandAllowed("PUBSUB", "readonly", false))
        // A subscription cannot ride the request/response hub uplink.
        assertFalse(CommandSecurityGuard.isCommandAllowed("SUBSCRIBE", "readwrite", false))
    }
}
