package com.redrelay.android.mesh

import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.core.DeviceTier
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.nio.ByteBuffer
import java.security.SecureRandom

enum class NatType {
    OPEN_IPV6,
    FULL_CONE,
    RESTRICTED_CONE,
    SYMMETRIC_CGNAT,
    UNKNOWN;

    val isRelayEligible: Boolean
        get() = this == OPEN_IPV6 || this == FULL_CONE || this == RESTRICTED_CONE
}

data class RelayEligibilityInput(
    val profile: AdaptiveNodeProfile,
    val freeRamMb: Long,
    val natType: NatType,
    val batteryPct: Int,
    val isCharging: Boolean,
    val batteryTempC: Float,
    val networkRttMs: Long,
    val hasIpv6Global: Boolean = false,
    val rttSamplesMs: List<Long> = emptyList(),
    val jitterMs: Long = 0L,
    val isUnmetered: Boolean = true,
    val allowMeteredOptIn: Boolean = false
)

data class RelayEligibilityResult(
    val eligible: Boolean,
    val natType: NatType,
    val ramOk: Boolean,
    val tierOk: Boolean,
    val natOk: Boolean,
    val powerOk: Boolean,
    val thermalOk: Boolean,
    val networkOk: Boolean,
    val reasons: List<String>
)

/**
 * Silent Hardware, NAT, Power, Thermal & RTT Eligibility Profiler.
 *
 * Strictly gates community regional relay opt-in prompts so low-RAM devices
 * (2GB/4GB), hot phones, low-battery phones, high-RTT links, and SYMMETRIC_CGNAT
 * carriers NEVER see the relay opt-in card or run a relay silently.
 */
object RelayEligibilityChecker {
    const val MIN_TOTAL_RAM_MB = 6144L // 6 GB
    const val MIN_FREE_RAM_MB = 1536L  // 1.5 GB
    const val MIN_BATTERY_PCT = 45
    const val MAX_BATTERY_TEMP_C = 39.0f
    const val MAX_JITTER_MS = 60L
    const val MAX_BASELINE_RTT_MS = 350L

    private const val STUN_MAGIC_COOKIE = 0x2112A442
    private const val STUN_BINDING_REQUEST: Short = 0x0001
    private const val STUN_ATTR_MAPPED_ADDRESS = 0x0001
    private const val STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020
    private val stunHosts = listOf(
        "stun.cloudflare.com" to 3478,
        "global.stun.twilio.com" to 3478,
        "stun.l.google.com" to 19302
    )

    internal fun computeMedianRtt(samples: List<Long>): Long? {
        val clean = samples.filter { it > 0L }.sorted()
        if (clean.isEmpty()) return null
        val mid = clean.size / 2
        return if (clean.size % 2 == 1) clean[mid] else (clean[mid - 1] + clean[mid]) / 2L
    }

    /**
     * Pure deterministic evaluator — fully testable offline without Android framework mocks.
     */
    fun evaluate(input: RelayEligibilityInput): RelayEligibilityResult {
        val reasons = mutableListOf<String>()

        val ramOk = input.profile.totalRamMb >= MIN_TOTAL_RAM_MB && input.freeRamMb >= MIN_FREE_RAM_MB
        if (input.profile.totalRamMb < MIN_TOTAL_RAM_MB) {
            reasons.add("Total RAM ${input.profile.totalRamMb}MB below 6 GB minimum")
        }
        if (input.freeRamMb < MIN_FREE_RAM_MB) {
            reasons.add("Free RAM ${input.freeRamMb}MB below 1.5 GB minimum")
        }

        // DeviceTierProfiler classifies >6144MB as PRO and 4096..6144MB as BALANCED.
        // Require non-low-RAM device with >=6GB total RAM (PRO or 6GB+ BALANCED).
        val tierOk = !input.profile.isLowRamDevice &&
            (input.profile.tier == DeviceTier.PRO ||
                (input.profile.tier == DeviceTier.BALANCED && input.profile.totalRamMb >= MIN_TOTAL_RAM_MB))
        if (!tierOk) {
            reasons.add("Device tier ${input.profile.tier.name} not eligible for relay role")
        }

        val effectiveNat = if (input.hasIpv6Global && input.natType == NatType.UNKNOWN) {
            NatType.OPEN_IPV6
        } else {
            input.natType
        }
        val natOk = effectiveNat.isRelayEligible
        if (!natOk) {
            reasons.add("NAT type ${effectiveNat.name} cannot accept inbound relay peers")
        }

        val powerOk = input.isCharging || input.batteryPct >= MIN_BATTERY_PCT
        if (!powerOk) {
            reasons.add("Battery ${input.batteryPct}% below ${MIN_BATTERY_PCT}% baseline (unplugged)")
        }

        val thermalOk = input.batteryTempC < MAX_BATTERY_TEMP_C
        if (!thermalOk) {
            reasons.add("Temperature ${input.batteryTempC}C >= ${MAX_BATTERY_TEMP_C}C limit")
        }

        val baselineRtt = computeMedianRtt(input.rttSamplesMs.take(5)) ?: input.networkRttMs
        val dynamicMaxRtt = maxOf((baselineRtt * 2.5).toLong(), baselineRtt + 90L)
        val networkOk = input.networkRttMs > 0L &&
            baselineRtt in 1L..MAX_BASELINE_RTT_MS &&
            input.networkRttMs <= dynamicMaxRtt &&
            input.jitterMs <= MAX_JITTER_MS &&
            (input.isUnmetered || input.allowMeteredOptIn)
        if (!networkOk) {
            when {
                !input.isUnmetered && !input.allowMeteredOptIn ->
                    reasons.add("Metered cellular connection requires explicit opt-in")
                input.jitterMs > MAX_JITTER_MS ->
                    reasons.add("Network jitter ${input.jitterMs}ms > ${MAX_JITTER_MS}ms threshold")
                baselineRtt !in 1L..MAX_BASELINE_RTT_MS ->
                    reasons.add("Baseline RTT ${baselineRtt}ms unreachable or above ${MAX_BASELINE_RTT_MS}ms")
                else ->
                    reasons.add("Network RTT ${input.networkRttMs}ms spiked above dynamic threshold ${dynamicMaxRtt}ms")
            }
        }

        return RelayEligibilityResult(
            eligible = ramOk && tierOk && natOk && powerOk && thermalOk && networkOk,
            natType = effectiveNat,
            ramOk = ramOk,
            tierOk = tierOk,
            natOk = natOk,
            powerOk = powerOk,
            thermalOk = thermalOk,
            networkOk = networkOk,
            reasons = reasons
        )
    }

    /**
     * Checks whether the device holds a globally routable IPv6 address.
     */
    fun detectGlobalIpv6Address(): String? {
        return runCatching {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            while (interfaces.hasMoreElements()) {
                val nif = interfaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                val addrs = nif.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet6Address &&
                        !addr.isLoopbackAddress &&
                        !addr.isLinkLocalAddress &&
                        !addr.isSiteLocalAddress &&
                        !addr.isMulticastAddress
                    ) {
                        val firstByte = addr.address[0].toInt() and 0xFF
                        // Exclude fc00::/7 unique local addresses
                        if ((firstByte and 0xFE) != 0xFC) {
                            return addr.hostAddress?.substringBefore('%')
                        }
                    }
                }
            }
            null
        }.getOrNull()
    }

    /**
     * 2-second dual-STUN + IPv6 probe classifying NAT topology:
     * OPEN_IPV6, FULL_CONE, RESTRICTED_CONE, SYMMETRIC_CGNAT, or UNKNOWN.
     */
    suspend fun probeNatType(timeoutMs: Int = 2000): Pair<NatType, Long> = withContext(Dispatchers.IO) {
        val globalV6 = detectGlobalIpv6Address()
        val t0 = System.currentTimeMillis()
        val mappedEndpoints = mutableListOf<String>()
        var measuredRtt = -1L

        val perProbeTimeout = (timeoutMs / stunHosts.size).coerceIn(400, 1200)
        runCatching {
            DatagramSocket().use { sock ->
                sock.soTimeout = perProbeTimeout
                for ((host, port) in stunHosts) {
                    val txId = ByteArray(12).also { SecureRandom().nextBytes(it) }
                    val req = ByteBuffer.allocate(20).apply {
                        putShort(STUN_BINDING_REQUEST)
                        putShort(0)
                        putInt(STUN_MAGIC_COOKIE)
                        put(txId)
                    }.array()
                    val addr = InetAddress.getByName(host)
                    val p0 = System.currentTimeMillis()
                    sock.send(DatagramPacket(req, req.size, addr, port))
                    val respBuf = ByteArray(512)
                    val respPkt = DatagramPacket(respBuf, respBuf.size)
                    sock.receive(respPkt)
                    if (measuredRtt < 0) measuredRtt = (System.currentTimeMillis() - p0).coerceAtLeast(1L)
                    parseStunMappedEndpoint(respBuf, respPkt.length, txId)?.let { mappedEndpoints.add(it) }
                }
            }
        }

        val rtt = if (measuredRtt > 0) measuredRtt else (System.currentTimeMillis() - t0).coerceAtLeast(1L)
        val natType = classifyFromStunSamples(globalV6 != null, mappedEndpoints)
        natType to rtt
    }

    internal fun classifyFromStunSamples(hasGlobalIpv6: Boolean, mappedEndpoints: List<String>): NatType {
        if (hasGlobalIpv6) return NatType.OPEN_IPV6
        if (mappedEndpoints.isEmpty()) return NatType.UNKNOWN
        if (mappedEndpoints.size >= 2) {
            return if (mappedEndpoints[0] == mappedEndpoints[1]) {
                NatType.FULL_CONE
            } else {
                NatType.SYMMETRIC_CGNAT
            }
        }
        return NatType.RESTRICTED_CONE
    }

    private fun parseStunMappedEndpoint(buf: ByteArray, len: Int, txId: ByteArray): String? {
        if (len < 20) return null
        val bb = ByteBuffer.wrap(buf, 0, len)
        val msgType = bb.short.toInt() and 0xFFFF
        val msgLen = bb.short.toInt() and 0xFFFF
        val cookie = bb.int
        if (msgType != 0x0101 || cookie != STUN_MAGIC_COOKIE) return null
        val respTx = ByteArray(12)
        bb.get(respTx)
        if (!respTx.contentEquals(txId)) return null

        val end = (20 + msgLen).coerceAtMost(len)
        while (bb.position() + 4 <= end) {
            val attrType = bb.short.toInt() and 0xFFFF
            val attrLen = bb.short.toInt() and 0xFFFF
            if (bb.position() + attrLen > end) break
            val attrStart = bb.position()
            if ((attrType == STUN_ATTR_XOR_MAPPED_ADDRESS || attrType == STUN_ATTR_MAPPED_ADDRESS) && attrLen >= 8) {
                bb.get() // reserved
                val family = bb.get().toInt() and 0xFF
                val rawPort = bb.short.toInt() and 0xFFFF
                if (family == 0x01) { // IPv4
                    val ipBytes = ByteArray(4)
                    bb.get(ipBytes)
                    val port = if (attrType == STUN_ATTR_XOR_MAPPED_ADDRESS) rawPort xor (STUN_MAGIC_COOKIE ushr 16) else rawPort
                    if (attrType == STUN_ATTR_XOR_MAPPED_ADDRESS) {
                        val cookieBytes = ByteBuffer.allocate(4).putInt(STUN_MAGIC_COOKIE).array()
                        for (i in 0..3) ipBytes[i] = (ipBytes[i].toInt() xor cookieBytes[i].toInt()).toByte()
                    }
                    val ip = Inet4Address.getByAddress(ipBytes).hostAddress
                    return "$ip:$port"
                }
            }
            val padded = (attrLen + 3) and 3.inv()
            bb.position((attrStart + padded).coerceAtMost(end))
        }
        return null
    }
}
