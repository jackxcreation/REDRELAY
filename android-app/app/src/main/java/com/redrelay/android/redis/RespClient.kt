package com.redrelay.android.redis

import android.net.LocalSocket
import android.net.LocalSocketAddress
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket

class RedisProtocolException(message: String) : RuntimeException(message)

/**
 * Thread-safe RESP2 client supporting both TCP (127.0.0.1:port) and Android Unix domain sockets.
 */
class RespClient(
    private val host: String = "127.0.0.1",
    private val port: Int = 6379,
    private val unixSocketPath: String? = null,
    private val username: String? = null,
    private val password: String? = null,
    private val db: Int = 0,
    private val connectTimeoutMs: Int = 4000,
    private val readTimeoutMs: Int = 5000
) : Closeable {

    private val lock = Any()
    private var tcpSocket: Socket? = null
    private var localSocket: LocalSocket? = null
    private var input: BufferedInputStream? = null
    private var output: BufferedOutputStream? = null
    private var currentDb: Int = -1

    private fun ensureConnected() {
        val alive = (tcpSocket != null && !tcpSocket!!.isClosed && tcpSocket!!.isConnected) ||
            (localSocket != null && localSocket!!.isConnected)
        if (alive && input != null && output != null) return

        closeQuietly()
        if (!unixSocketPath.isNullOrBlank()) {
            val ls = LocalSocket()
            ls.connect(LocalSocketAddress(unixSocketPath, LocalSocketAddress.Namespace.FILESYSTEM))
            ls.soTimeout = readTimeoutMs
            localSocket = ls
            input = BufferedInputStream(ls.inputStream, 16 * 1024)
            output = BufferedOutputStream(ls.outputStream, 16 * 1024)
        } else {
            val s = Socket()
            s.tcpNoDelay = true
            s.keepAlive = true
            s.soTimeout = readTimeoutMs
            s.connect(InetSocketAddress(host, port), connectTimeoutMs)
            tcpSocket = s
            input = BufferedInputStream(s.getInputStream(), 16 * 1024)
            output = BufferedOutputStream(s.getOutputStream(), 16 * 1024)
        }

        if (!password.isNullOrBlank()) {
            val authArgs = if (!username.isNullOrBlank()) {
                listOf("AUTH", username, password)
            } else {
                listOf("AUTH", password)
            }
            sendRaw(authArgs)
            readResp()
        }
        if (db > 0) {
            sendRaw(listOf("SELECT", db.toString()))
            readResp()
        }
        currentDb = db
    }

    fun call(vararg parts: Any?): Any? = callList(parts.map { it?.toString() ?: "" })

    fun callList(args: List<String>): Any? = synchronized(lock) {
        ensureConnected()
        try {
            sendRaw(args)
            return@synchronized readResp()
        } catch (e: RedisProtocolException) {
            throw e
        } catch (e: Exception) {
            closeQuietly()
            throw e
        }
    }

    fun pipeline(commands: List<List<String>>, atomic: Boolean = false): List<Result<Any?>> = synchronized(lock) {
        ensureConnected()
        try {
            val out = output!!
            if (atomic) writeCommand(out, listOf("MULTI"))
            for (cmd in commands) writeCommand(out, cmd)
            if (atomic) writeCommand(out, listOf("EXEC"))
            out.flush()

            if (!atomic) {
                return@synchronized commands.map {
                    try {
                        Result.success(readResp())
                    } catch (e: RedisProtocolException) {
                        Result.failure(e)
                    }
                }
            } else {
                // MULTI response (+OK)
                readResp()
                // QUEUED responses
                val queuedErrors = mutableListOf<Pair<Int, Throwable>>()
                commands.forEachIndexed { idx, _ ->
                    try {
                        readResp()
                    } catch (e: RedisProtocolException) {
                        queuedErrors.add(idx to e)
                    }
                }
                if (queuedErrors.isNotEmpty()) {
                    try {
                        sendRaw(listOf("DISCARD"))
                        readResp()
                    } catch (_: Exception) {
                    }
                    throw queuedErrors.first().second
                }
                val execRes = readResp()
                val arr = execRes as? List<*> ?: throw RedisProtocolException("EXEC returned null (WATCH conflict)")
                return@synchronized arr.map { item ->
                    if (item is RedisProtocolException) Result.failure(item)
                    else Result.success(item)
                }
            }
        } catch (e: RedisProtocolException) {
            throw e
        } catch (e: Exception) {
            closeQuietly()
            throw e
        }
    }

    private fun sendRaw(args: List<String>) {
        val out = output ?: throw IllegalStateException("Socket not connected")
        writeCommand(out, args)
        out.flush()
    }

    private fun writeCommand(out: OutputStream, args: List<String>) {
        // Allocation-light RESP framing: no interpolated header strings or
        // toByteArray() per argument on the command hot path.
        out.write('*'.code)
        writeAsciiInt(out, args.size)
        out.write(CRLF)
        for (arg in args) {
            val bytes = arg.toByteArray(Charsets.UTF_8)
            out.write('$'.code)
            writeAsciiInt(out, bytes.size)
            out.write(CRLF)
            out.write(bytes)
            out.write(CRLF)
        }
    }

    private fun writeAsciiInt(out: OutputStream, value: Int) {
        if (value == 0) {
            out.write('0'.code)
            return
        }
        var v = value
        val digits = CharArray(10)
        var pos = digits.size
        while (v > 0) {
            digits[--pos] = '0' + (v % 10)
            v /= 10
        }
        for (i in pos until digits.size) out.write(digits[i].code)
    }

    private companion object {
        val CRLF = byteArrayOf('\r'.code.toByte(), '\n'.code.toByte())
    }

    private fun readResp(): Any? {
        val inp = input ?: throw EOFException("Stream closed")
        val prefix = inp.read()
        if (prefix == -1) throw EOFException("Unexpected EOF from Redis")
        return when (prefix.toChar()) {
            '+' -> readLine(inp)
            '-' -> throw RedisProtocolException(readLine(inp))
            ':' -> readLine(inp).toLong()
            '$' -> {
                val len = readLine(inp).toInt()
                if (len > 64 * 1024 * 1024) throw RedisProtocolException("Bulk string too large: $len")
                if (len < 0) null
                else {
                    val buf = ByteArray(len)
                    var off = 0
                    while (off < len) {
                        val r = inp.read(buf, off, len - off)
                        if (r == -1) throw EOFException("Truncated bulk string")
                        off += r
                    }
                    // consume CRLF
                    inp.read()
                    inp.read()
                    String(buf, Charsets.UTF_8)
                }
            }
            '*' -> {
                val count = readLine(inp).toInt()
                if (count > 1_000_000) throw RedisProtocolException("Array too large: $count")
                if (count < 0) null
                else {
                    val list = ArrayList<Any?>(count)
                    for (i in 0 until count) {
                        try {
                            list.add(readResp())
                        } catch (e: RedisProtocolException) {
                            list.add(e)
                        }
                    }
                    list
                }
            }
            else -> throw RedisProtocolException("Unsupported RESP prefix: ${prefix.toChar()}")
        }
    }

    private fun readLine(inp: InputStream): String {
        val baos = ByteArrayOutputStream(64)
        while (true) {
            val b = inp.read()
            if (b == -1) throw EOFException("EOF while reading RESP line")
            if (baos.size() > 65_536) throw RedisProtocolException("RESP line too long")
            if (b == '\r'.code) {
                val next = inp.read()
                if (next == '\n'.code || next == -1) break
                baos.write(b)
                baos.write(next)
            } else {
                baos.write(b)
            }
        }
        return String(baos.toByteArray(), Charsets.UTF_8)
    }

    private fun closeQuietly() {
        try { tcpSocket?.close() } catch (_: Exception) {}
        try { localSocket?.close() } catch (_: Exception) {}
        tcpSocket = null
        localSocket = null
        input = null
        output = null
        currentDb = -1
    }

    override fun close() = synchronized(lock) {
        closeQuietly()
    }
}
