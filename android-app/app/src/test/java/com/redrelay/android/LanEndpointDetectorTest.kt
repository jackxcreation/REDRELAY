package com.redrelay.android

import com.redrelay.android.mesh.LanEndpointDetector
import com.redrelay.android.mesh.NetworkInterfaceSnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LanEndpointDetectorTest {

    @Test
    fun `keeps hotspot and Wi-Fi RFC1918 IPv4 and filters rmnet ccmni loopback link-local and public IPs`() {
        val snapshots = listOf(
            NetworkInterfaceSnapshot("lo", true, true, listOf("127.0.0.1")),
            NetworkInterfaceSnapshot("rmnet_data0", true, false, listOf("10.112.45.22")),
            NetworkInterfaceSnapshot("ccmni1", true, false, listOf("10.55.66.77")),
            NetworkInterfaceSnapshot("wlan0", true, false, listOf("192.168.1.42", "169.254.10.5", "8.8.8.8")),
            NetworkInterfaceSnapshot("ap0", true, false, listOf("192.168.43.1")),
            NetworkInterfaceSnapshot("swlan0", true, false, listOf("10.0.0.1")),
            NetworkInterfaceSnapshot("eth0", true, false, listOf("172.16.5.9")),
            NetworkInterfaceSnapshot("tun0", true, false, listOf("10.99.0.2"))
        )

        val eps = LanEndpointDetector.detectLanEndpoints(port = 6390) { snapshots }
        val ips = eps.map { it.ip }
        assertEquals(listOf("192.168.1.42", "192.168.43.1", "10.0.0.1", "172.16.5.9"), ips)
        assertTrue(eps.all { it.port == 6390 })
    }

    @Test
    fun `handles Android 11+ SELinux SecurityException safely without crashing`() {
        val eps = LanEndpointDetector.detectLanEndpoints {
            throw SecurityException("Permission denied on netlink socket")
        }
        assertTrue(eps.isEmpty())
    }
}
