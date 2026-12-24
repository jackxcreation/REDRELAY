package com.redrelay.android.core

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import java.io.File
import java.io.FileInputStream
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.security.MessageDigest
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object OffsiteS3Backup {

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    private val AMZ_DATE_FMT = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'")
    private val DATE_STAMP_FMT = DateTimeFormatter.ofPattern("yyyyMMdd")

    private fun isBlockedHostOrIp(host: String): Boolean {
        val h = host.trim('[', ']').lowercase()
        if (h.isEmpty() || h == "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
            return true
        }
        return try {
            val addrs = InetAddress.getAllByName(h)
            addrs.any { addr ->
                addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress ||
                    addr.isSiteLocalAddress || addr.isMulticastAddress ||
                    (addr is Inet4Address && isBlockedIpv4(addr.address)) ||
                    (addr is Inet6Address && isBlockedIpv6(addr))
            }
        } catch (_: Exception) {
            true
        }
    }

    private fun isBlockedIpv4(bytes: ByteArray): Boolean {
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        if (b0 == 0 || b0 == 10 || b0 == 127) return true
        if (b0 == 169 && b1 == 254) return true
        if (b0 == 172 && b1 in 16..31) return true
        if (b0 == 192 && b1 == 168) return true
        if (b0 == 100 && b1 in 64..127) return true // CGNAT
        if (b0 >= 224) return true
        return false
    }

    private fun isBlockedIpv6(addr: Inet6Address): Boolean {
        val b0 = addr.address[0].toInt() and 0xFF
        return (b0 and 0xFE) == 0xFC // fc00::/7 unique local
    }

    private fun hmacSha256(key: ByteArray, data: String): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data.toByteArray(Charsets.UTF_8))
    }

    private fun sha256Hex(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { inp ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val r = inp.read(buf)
                if (r <= 0) break
                md.update(buf, 0, r)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun sha256Hex(str: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(str.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun encodeRfc3986(input: String): String {
        val sb = StringBuilder()
        for (b in input.toByteArray(Charsets.UTF_8)) {
            val c = b.toInt() and 0xFF
            val ch = c.toChar()
            if (ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch == '-' || ch == '_' || ch == '.' || ch == '~') {
                sb.append(ch)
            } else {
                sb.append("%%%02X".format(c))
            }
        }
        return sb.toString()
    }

    fun upload(cfg: OffsiteBackupConfig, file: File, fileName: String): String {
        require(cfg.endpoint.startsWith("https://", ignoreCase = true)) {
            "Offsite S3 endpoint must use https://"
        }
        val uri = URI(cfg.endpoint.trimEnd('/'))
        val host = uri.host ?: throw IllegalArgumentException("Invalid S3 endpoint host")
        require(!isBlockedHostOrIp(host)) { "Blocked private/loopback/metadata S3 host: $host" }
        require(cfg.accessKeyId.isNotBlank() && cfg.secretAccessKey.isNotBlank()) {
            "S3 accessKeyId and secretAccessKey are required"
        }

        val cleanPrefix = cfg.prefix.trim('/').let { if (it.isEmpty()) "" else "$it/" }
        val objectKey = "$cleanPrefix$fileName"
        val encodedPath = "/${encodeRfc3986(cfg.bucket)}/" +
            objectKey.split('/').joinToString("/") { encodeRfc3986(it) }

        val targetUrl = "${uri.scheme}://${uri.authority}$encodedPath"
        val now = ZonedDateTime.now(ZoneOffset.UTC)
        val amzDate = AMZ_DATE_FMT.format(now)
        val dateStamp = DATE_STAMP_FMT.format(now)
        val region = cfg.region.ifBlank { "auto" }
        val payloadHash = sha256Hex(file)
        val hostHeader = uri.authority

        val canonicalHeaders = "host:$hostHeader\nx-amz-content-sha256:$payloadHash\nx-amz-date:$amzDate\n"
        val signedHeaders = "host;x-amz-content-sha256;x-amz-date"
        val canonicalRequest = "PUT\n$encodedPath\n\n$canonicalHeaders\n$signedHeaders\n$payloadHash"
        val credentialScope = "$dateStamp/$region/s3/aws4_request"
        val stringToSign = "AWS4-HMAC-SHA256\n$amzDate\n$credentialScope\n${sha256Hex(canonicalRequest)}"

        val kDate = hmacSha256("AWS4${cfg.secretAccessKey}".toByteArray(Charsets.UTF_8), dateStamp)
        val kRegion = hmacSha256(kDate, region)
        val kService = hmacSha256(kRegion, "s3")
        val kSigning = hmacSha256(kService, "aws4_request")
        val signature = hmacSha256(kSigning, stringToSign).joinToString("") { "%02x".format(it) }

        val authHeader = "AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/$credentialScope, SignedHeaders=$signedHeaders, Signature=$signature"
        val body = file.asRequestBody("application/octet-stream".toMediaType())

        val req = Request.Builder()
            .url(targetUrl)
            .put(body)
            .header("Host", hostHeader)
            .header("x-amz-date", amzDate)
            .header("x-amz-content-sha256", payloadHash)
            .header("Authorization", authHeader)
            .build()

        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                val errBody = resp.body?.string()?.take(200) ?: ""
                throw IllegalStateException("S3 PUT failed HTTP ${resp.code}: $errBody")
            }
        }
        return objectKey
    }
}
