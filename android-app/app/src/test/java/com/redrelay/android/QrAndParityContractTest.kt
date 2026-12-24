package com.redrelay.android

import com.redrelay.android.ui.design.QrCodeEncoder
import com.redrelay.android.ui.navigation.MoreRoute
import com.redrelay.android.ui.navigation.PrimaryTab
import com.redrelay.android.ui.navigation.parseRedRelayDeepLinkString
import com.redrelay.android.ui.screens.tryDecodeJwtPreview
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QrAndParityContractTest {

    @Test
    fun qrEncoderGeneratesValidFinderPatternsForUpiPayload() {
        val payload = "upi://pay?pa=redrelay@upi&pn=RedRelay&am=99&cu=INR&tn=RedRelay%20sponsor%20tip"
        val mat = QrCodeEncoder.encodeMatrix(payload)
        assertNotNull(mat)
        val n = mat!!.size
        // Version 3+ expected for 84-byte UPI payload: square matrix of size 4*v+17
        assertTrue(n >= 29 && (n - 17) % 4 == 0)

        // Top-left 7x7 finder box corners and center 3x3 solid dark
        assertTrue(mat[0][0])
        assertTrue(mat[0][6])
        assertTrue(mat[6][0])
        assertTrue(mat[3][3])
        // Separator around top-left finder
        assertTrue(!mat[0][7] && !mat[7][0])
        // Format info dark module at (size - 8, 8)
        assertTrue(mat[n - 8][8])
        // Mirror consistency between vertical & horizontal format bit copies
        for (i in 0..5) {
            assertEquals("Format copy mirror at index $i", mat[i][8], mat[8][n - 1 - i])
        }
        assertEquals(mat[7][8], mat[8][n - 7])
        assertEquals(mat[8][8], mat[8][n - 8])
        assertEquals(mat[n - 7][8], mat[8][7])
        for (i in 9..14) {
            assertEquals("Format copy mirror at index $i", mat[n - 15 + i][8], mat[8][15 - i - 1])
        }
    }

    @Test
    fun qrEncoderReturnsNullAboveVersion10ByteCapacity() {
        val oversized = "x".repeat(300)
        assertNull(QrCodeEncoder.encodeMatrix(oversized))
    }

    @Test
    fun deepLinkParsesGuidesRouteAndBlocksMaliciousUserInfo() {
        val target = parseRedRelayDeepLinkString("redrelay://guides")
        assertNotNull(target)
        assertEquals(PrimaryTab.MORE, target?.tab)
        assertEquals(MoreRoute.GuidesAndStatus, target?.moreRoute)

        assertNull(parseRedRelayDeepLinkString("redrelay://evil@guides"))
    }

    @Test
    fun jwtPreviewDecodesHeaderAndPayloadSafely() {
        // {"alg":"HS256","typ":"JWT"}.{"sub":"u1","role":"owner"}.sig
        val jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1MSIsInJvbGUiOiJvd25lciJ9.sig"
        val preview = tryDecodeJwtPreview(jwt)
        assertNotNull(preview)
        assertTrue(preview!!.contains("\"alg\": \"HS256\""))
        assertTrue(preview.contains("\"role\": \"owner\""))
        assertNull(tryDecodeJwtPreview("not-a-jwt"))
    }
}
