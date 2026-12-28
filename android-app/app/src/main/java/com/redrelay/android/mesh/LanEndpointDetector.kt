package com.redrelay.android.mesh

import java.net.Inet4Address
import java.net.NetworkInterface

data class LanEndpoint(
    val ip: String,
    val port: Int = LanEndpointDetector.DEFAULT_LAN_PORT
) {
    fun toMap(): Map<String, Any> = mapOf("ip" to ip, "port" to port)
}

data class NetworkInterfaceSnapshot(
    val name: String,
    val isUp: Boolean,
    val isLoopback: Boolean,
    val ipv4Addresses: List<String>
)

/**
 * Safe Android Wi-Fi & Hotspot/Tethering LAN IPv4 Endpoint Detector.
 *
 * - Keeps private RFC1918 IPv4 addresses (192.168.x.x, 10.x.x.x, 172.16.0.0/12),
 *   including Android hotspot/tethering interfaces (wlan*, ap*, swlan*, rndis*).
 * - Excludes loopback (127.x), link-local (169.254.x), and carrier cellular
 *   interfaces (rmnet*, ccmni*).
 * - Gracefully catches SecurityException / SocketException so Android 11+
 *   SELinux netlink restrictions never crash or spam logs.
 */
object LanEndpointDetector {
    const val DEFAULT_LAN_PORT = 6390

    private val EXCLUDED_IF_PREFIXES = listOf("rmnet", "ccmni", "lo", "dummy", "tun", "ppp", "ipsec", "v4-rmnet")
    private val PREFERRED_IF_PREFIXES = listOf("wlan", "ap", "swlan", "softap", "rndis", "eth")

    fun isPrivateRfc1918Ipv4(ipRaw: String): Boolean {
        val ip = ipRaw.trim()
        val parts = ip.split(".")
        if (parts.size != 4) return false
        val octets = parts.map { it.toIntOrNull() ?: return false }
        if (octets.any { it !in 0..255 }) return false
        val (a, b) = octets
        if (a == 127) return false              // loopback
        if (a == 169 && b == 254) return false  // link-local
        if (a == 10) return true                // 10.0.0.0/8 (hotspot/LAN)
        if (a == 192 && b == 168) return true   // 192.168.0.0/16 (Wi-Fi/hotspot)
        if (a == 172 && b in 16..31) return true // 172.16.0.0/12
        return false
    }

    fun isExcludedInterface(name: String): Boolean {
        val n = name.trim().lowercase()
        if (n.isEmpty()) return true
        return EXCLUDED_IF_PREFIXES.any { n.startsWith(it) }
    }

    /**
     * Pure deterministic filter so unit tests can verify hotspot/carrier/SELinux rules offline.
     */
    fun filterSnapshots(
        snapshots: List<NetworkInterfaceSnapshot>,
        port: Int = DEFAULT_LAN_PORT
    ): List<LanEndpoint> {
        val safePort = port.coerceIn(1024, 65535)
        val ranked = mutableListOf<Pair<Int, LanEndpoint>>()
        val seen = LinkedHashSet<String>()

        for (nif in snapshots) {
            if (!nif.isUp || nif.isLoopback) continue
            if (isExcludedInterface(nif.name)) continue
            val lower = nif.name.lowercase()
            val priority = if (PREFERRED_IF_PREFIXES.any { lower.startsWith(it) }) 0 else 1
            for (rawIp in nif.ipv4Addresses) {
                val ip = rawIp.trim()
                if (isPrivateRfc1918Ipv4(ip) && seen.add(ip)) {
                    ranked.add(priority to LanEndpoint(ip = ip, port = safePort))
                }
            }
        }
        return ranked.sortedBy { it.first }.map { it.second }.take(8)
    }

    /**
     * Safe live Android enumeration catching SecurityException / SocketException cleanly.
     */
    fun detectLanEndpoints(
        port: Int = DEFAULT_LAN_PORT,
        provider: () -> List<NetworkInterfaceSnapshot> = ::readSystemSnapshots
    ): List<LanEndpoint> {
        return try {
            filterSnapshots(provider(), port)
        } catch (_: SecurityException) {
            emptyList()
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun readSystemSnapshots(): List<NetworkInterfaceSnapshot> {
        val out = mutableListOf<NetworkInterfaceSnapshot>()
        val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
        while (interfaces.hasMoreElements()) {
            val nif = interfaces.nextElement()
            val v4s = mutableListOf<String>()
            val addrs = nif.inetAddresses
            while (addrs.hasMoreElements()) {
                val addr = addrs.nextElement()
                if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                    addr.hostAddress?.let { v4s.add(it) }
                }
            }
            out.add(
                NetworkInterfaceSnapshot(
                    name = nif.name.orEmpty(),
                    isUp = runCatching { nif.isUp }.getOrDefault(false),
                    isLoopback = runCatching { nif.isLoopback }.getOrDefault(true),
                    ipv4Addresses = v4s
                )
            )
        }
        return out
    }
}
