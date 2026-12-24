package com.redrelay.android.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.ArrayDeque

class AuditLogger(private val auditLogFile: File) {

    companion object {
        private const val MAX_AUDIT_BYTES = 5L * 1024L * 1024L
        private const val MAX_RING = 300
        private val SENSITIVE_ARG_CMDS = setOf(
            "AUTH", "HELLO", "CONFIG", "ACL", "EVAL", "EVALSHA", "FUNCTION", "MIGRATE", "RESET"
        )
        private val IST_ZONE = ZoneOffset.ofHoursMinutes(5, 30)
        private val IST_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS").withZone(IST_ZONE)

        fun formatIstTimestamp(): String = "${IST_FMT.format(Instant.now())} IST"
    }

    private val lock = Any()
    private val ring = ArrayDeque<String>(MAX_RING + 10)
    private val _logsFlow = MutableStateFlow<List<String>>(emptyList())
    val logsFlow: StateFlow<List<String>> = _logsFlow.asStateFlow()

    @Volatile
    var livePushListener: ((String) -> Unit)? = null
    private var windowStartMs = 0L
    private var windowCount = 0

    init {
        synchronized(lock) {
            try {
                auditLogFile.parentFile?.mkdirs()
                if (auditLogFile.exists()) {
                    runCatching {
                        auditLogFile.setReadable(false, false); auditLogFile.setReadable(true, true)
                        auditLogFile.setWritable(false, false); auditLogFile.setWritable(true, true)
                    }
                    // Tail-read only: reading the whole (up to 5MB) log on
                    // the main thread at Application.onCreate delayed startup.
                    val tailBytes = 64 * 1024
                    val len = auditLogFile.length()
                    val text = java.io.RandomAccessFile(auditLogFile, "r").use { raf ->
                        val start = maxOf(0L, len - tailBytes)
                        raf.seek(start)
                        val buf = ByteArray((len - start).toInt())
                        raf.readFully(buf)
                        String(buf, Charsets.UTF_8)
                    }
                    val lines = text.lines().filter { it.isNotBlank() }
                    lines.takeLast(80).forEach { ring.addLast(it) }
                    _logsFlow.value = ring.toList().asReversed()
                }
            } catch (_: Exception) {
            }
        }
    }

    fun write(line: String) {
        val clean = line.trimEnd()
        if (clean.isEmpty()) return
        synchronized(lock) {
            ring.addLast(clean)
            while (ring.size > MAX_RING) ring.removeFirst()
            // Copying+reversing 300 lines per command is wasted work when
            // no UI is collecting the log stream.
            if (_logsFlow.subscriptionCount.value > 0) {
                _logsFlow.value = ring.toList().asReversed()
            }

            try {
                auditLogFile.parentFile?.mkdirs()
                if (auditLogFile.exists() && auditLogFile.length() > MAX_AUDIT_BYTES) {
                    val prev = File(auditLogFile.parentFile, "${auditLogFile.name}.prev")
                    if (prev.exists()) prev.delete()
                    auditLogFile.renameTo(prev)
                }
                auditLogFile.appendText("$clean\n", Charsets.UTF_8)
            } catch (_: Exception) {
            }

            val listener = livePushListener
            if (listener != null) {
                val now = System.currentTimeMillis()
                if (now - windowStartMs > 1000L) {
                    windowStartMs = now
                    windowCount = 0
                }
                if (windowCount < 15) {
                    windowCount++
                    try {
                        listener(clean)
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    fun logCommand(
        cfg: RedRelayConfig,
        sourceTag: String,
        db: Int,
        cmdUpper: String,
        args: List<String>,
        result: Any?,
        durationMs: Double,
        error: Throwable?
    ) {
        val ts = formatIstTimestamp()
        // Audit lines are also pushed live to the hub: never log the first
        // argument of credential/script-bearing commands.
        val key = if (cmdUpper in SENSITIVE_ARG_CMDS) "<redacted>"
                  else args.firstOrNull()?.take(80) ?: "-"
        val durStr = "%.2f".format(durationMs)
        if (error != null) {
            write("[$ts] ERROR    | src=$sourceTag | DB:$db | $cmdUpper $key | ${durStr}ms | ${error.message}")
            return
        }
        if (cmdUpper in CommandSecurityGuard.DELETE_CMDS) {
            if (cfg.auditLogWrites) {
                write("[$ts] DELETE   | src=$sourceTag | DB:$db | $cmdUpper $key | ${durStr}ms")
            }
            return
        }
        if (cmdUpper in CommandSecurityGuard.WRITE_CMDS) {
            if (cfg.auditLogWrites) {
                val sz = args.getOrNull(1)?.toByteArray(Charsets.UTF_8)?.size ?: 0
                write("[$ts] WRITE_IN | src=$sourceTag | DB:$db | $cmdUpper $key | ${sz}B | ${durStr}ms")
            }
            return
        }
        if (cfg.auditLogReads && cmdUpper != "PING") {
            val hit = if (result != null) "HIT" else "MISS"
            write("[$ts] READ_OUT | src=$sourceTag | DB:$db | $cmdUpper $key | $hit | ${durStr}ms")
        }
    }

    fun getRing(): List<String> = synchronized(lock) { ring.toList().asReversed() }

    fun clear() = synchronized(lock) {
        ring.clear()
        _logsFlow.value = emptyList()
        // Clear means clear: also truncate the on-disk log (and rotation)
        // so entries do not reappear on next launch.
        runCatching { auditLogFile.writeText("", Charsets.UTF_8) }
        runCatching {
            val prev = File(auditLogFile.parentFile, "${auditLogFile.name}.prev")
            if (prev.exists()) prev.delete()
        }
    }
}
