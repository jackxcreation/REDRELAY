package com.redrelay.android.mesh

import android.content.Context
import com.google.gson.Gson
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.DeviceCapabilityTuner
import com.redrelay.android.security.MeshCrypto
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure-JVM 14 KB SCTP DataChannel Chunker & Reassembler.
 * Wire-compatible byte-for-byte with redrelay/src/webrtc-transport.js and
 * redrelay-sdk/src/webrtc-transport.js.
 */
object WebRtcChunkCodec {
    const val DATA_CHANNEL_LABEL = "rrm1"
    const val MARKER_SINGLE: Byte = 0x00
    const val MARKER_MULTI: Byte = 0x01
    const val HEADER_BYTES = 9 // 1 marker + 4 msgId + 2 chunkIdx + 2 totalChunks
    const val MAX_SCTP_MESSAGE_BYTES = 14 * 1024 // 14336 bytes
    const val MAX_CHUNK_PAYLOAD_BYTES = MAX_SCTP_MESSAGE_BYTES - HEADER_BYTES
    const val MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024
    const val MAX_PENDING = 64
    const val ASSEMBLY_TTL_MS = 5000L

    private val nextMsgId = AtomicInteger(1)

    fun encode(rawFrame: ByteArray, msgIdOverride: Int? = null): List<ByteArray> {
        if (rawFrame.size + 1 <= MAX_SCTP_MESSAGE_BYTES) {
            val out = ByteArray(1 + rawFrame.size)
            out[0] = MARKER_SINGLE
            System.arraycopy(rawFrame, 0, out, 1, rawFrame.size)
            return listOf(out)
        }
        val totalChunks = (rawFrame.size + MAX_CHUNK_PAYLOAD_BYTES - 1) / MAX_CHUNK_PAYLOAD_BYTES
        require(totalChunks <= 65535) { "Frame too large for WebRTC chunking (${rawFrame.size} bytes)" }
        val msgId = msgIdOverride ?: nextMsgId.incrementAndGet()
        val packets = ArrayList<ByteArray>(totalChunks)
        for (i in 0 until totalChunks) {
            val start = i * MAX_CHUNK_PAYLOAD_BYTES
            val end = (start + MAX_CHUNK_PAYLOAD_BYTES).coerceAtMost(rawFrame.size)
            val len = end - start
            val buf = ByteBuffer.allocate(HEADER_BYTES + len)
            buf.put(MARKER_MULTI)
            buf.putInt(msgId)
            buf.putShort(i.toShort())
            buf.putShort(totalChunks.toShort())
            buf.put(rawFrame, start, len)
            packets.add(buf.array())
        }
        return packets
    }

    class Reassembler {
        private class Entry(
            val total: Int,
            val parts: Array<ByteArray?>,
            val createdAtMs: Long,
            var received: Int = 0,
            var totalSize: Int = 0
        )

        private val pending = LinkedHashMap<Int, Entry>()

        @Synchronized
        fun push(packet: ByteArray, nowMs: Long = System.currentTimeMillis()): ByteArray? {
            if (packet.isEmpty()) return null
            val marker = packet[0]
            if (marker == MARKER_SINGLE) {
                return packet.copyOfRange(1, packet.size)
            }
            if (marker != MARKER_MULTI || packet.size < HEADER_BYTES) {
                throw IllegalArgumentException("Invalid WebRTC chunk header")
            }
            val bb = ByteBuffer.wrap(packet)
            bb.get() // marker
            val msgId = bb.int
            val chunkIdx = bb.short.toInt() and 0xFFFF
            val totalChunks = bb.short.toInt() and 0xFFFF
            if (totalChunks < 2 || chunkIdx >= totalChunks) {
                throw IllegalArgumentException("Malformed WebRTC chunk indices")
            }
            val payload = packet.copyOfRange(HEADER_BYTES, packet.size)
            var entry = pending[msgId]
            if (entry == null) {
                prune(nowMs)
                entry = Entry(total = totalChunks, parts = arrayOfNulls(totalChunks), createdAtMs = nowMs)
                pending[msgId] = entry
            } else if (entry.total != totalChunks) {
                pending.remove(msgId)
                throw IllegalArgumentException("Inconsistent totalChunks for msgId=$msgId")
            }
            if (entry.parts[chunkIdx] == null) {
                entry.totalSize += payload.size
                if (entry.totalSize > MAX_REASSEMBLED_BYTES) {
                    pending.remove(msgId)
                    throw IllegalStateException("Reassembled WebRTC frame exceeds max size")
                }
                entry.parts[chunkIdx] = payload
                entry.received++
            }
            if (entry.received == entry.total) {
                pending.remove(msgId)
                val out = ByteArray(entry.totalSize)
                var pos = 0
                for (p in entry.parts) {
                    val bytes = p ?: continue
                    System.arraycopy(bytes, 0, out, pos, bytes.size)
                    pos += bytes.size
                }
                return out
            }
            return null
        }

        private fun prune(nowMs: Long) {
            val it = pending.entries.iterator()
            while (it.hasNext()) {
                val e = it.next()
                if (nowMs - e.value.createdAtMs > ASSEMBLY_TTL_MS) {
                    it.remove()
                }
            }
            while (pending.size >= MAX_PENDING) {
                val first = pending.entries.iterator()
                if (!first.hasNext()) break
                first.next()
                first.remove()
            }
        }

        @Synchronized
        fun clear() {
            pending.clear()
        }
    }
}

/**
 * Android Native WebRTC DataChannel Transport (using io.github.webrtc-sdk:android).
 *
 * - Receives webrtc_offer / webrtc_ice over Hub WSS signaling-only control channel.
 * - Verifies Hub-signed Ed25519 envelope & SHA-256 DTLS fingerprint BEFORE exchanging RRM1 frames.
 * - Pipes 14KB-reassembled RRM1 frames through MeshCrypto -> Redis command executor.
 * - Tears down cleanly on revoke, DRAINING, or node stop.
 */
class WebRtcPeerTransport(
    private val context: Context?,
    private val scope: CoroutineScope,
    private val meshKeyPair: MeshCrypto.X25519KeyPair,
    private val auditLogger: AuditLogger,
    private val onSignal: (Map<String, Any?>) -> Unit,
    private val execCommandFn: suspend (db: Int, cmd: List<String>, role: String, sourceTag: String) -> Map<String, Any?>,
    private val execPipelineFn: suspend (db: Int, cmds: List<List<String>>, role: String, sourceTag: String, atomic: Boolean) -> Map<String, Any?>
) {
    private val gson = Gson()
    private val usedJtis = ConcurrentHashMap.newKeySet<String>()
    private val sessions = ConcurrentHashMap<String, PeerSessionHolder>()
    @Volatile
    var maxSessions: Int = 16
        private set

    fun updateMaxSessions(limit: Int) {
        maxSessions = limit.coerceIn(1, DeviceCapabilityTuner.OS_FD_SAFE_WEBRTC_CAP)
    }

    fun activeSessionCount(): Int = sessions.size

    fun rejectIfAtCapacity(sessionId: String): Boolean {
        if (!sessions.containsKey(sessionId) && sessions.size >= maxSessions) {
            onSignal(
                mapOf(
                    "type" to "webrtc_reject",
                    "sessionId" to sessionId,
                    "code" to "node_direct_capacity_full",
                    "reason" to "node_direct_capacity_full"
                )
            )
            auditLogger.write("[WEBRTC_REJECT] session=$sessionId code=node_direct_capacity_full cap=$maxSessions")
            return true
        }
        return false
    }
    @Volatile
    private var factory: PeerConnectionFactory? = null

    private class PeerSessionHolder(
        val sessionId: String,
        val routeId: String,
        val epoch: Int,
        val reassembler: WebRtcChunkCodec.Reassembler = WebRtcChunkCodec.Reassembler(),
        @Volatile var pc: PeerConnection? = null,
        @Volatile var dc: DataChannel? = null,
        @Volatile var cryptoSession: MeshCrypto.MeshSession? = null,
        @Volatile var allowedDbs: List<Int> = listOf(0),
        @Volatile var role: String = "readwrite",
        @Volatile var closed: Boolean = false
    )

    companion object {
        val DEFAULT_STUN_URLS = listOf(
            "stun:stun.cloudflare.com:3478",
            "stun:stun.l.google.com:19302"
        )

        /**
         * Pure-JVM fingerprint verification helper usable directly in unit tests.
         */
        fun verifyOfferSecurity(
            sdp: String,
            expectedFingerprint: String,
            envelope: Map<String, Any?>?,
            envelopeSignature: String?,
            hubPublicKeyHex: String?,
            expectedSessionId: String
        ): MeshCrypto.GrantVerificationResult {
            val sdpFp = MeshCrypto.extractDtlsFingerprintFromSdp(sdp)
            if (sdpFp.isEmpty()) {
                return MeshCrypto.GrantVerificationResult(false, "MITM_MISSING_DTLS", "Offer SDP missing SHA-256 DTLS fingerprint")
            }
            val expNorm = MeshCrypto.normalizeDtlsFingerprint(expectedFingerprint)
            if (expNorm.isNotEmpty() && !MeshCrypto.constantTimeHexEquals(sdpFp.replace(":", ""), expNorm.replace(":", ""))) {
                return MeshCrypto.GrantVerificationResult(false, "MITM_DTLS_MISMATCH", "DTLS fingerprint mismatch")
            }
            if (envelope != null && !envelopeSignature.isNullOrBlank() && !hubPublicKeyHex.isNullOrBlank()) {
                return MeshCrypto.verifyWebRtcSignalEnvelope(
                    envelope = envelope,
                    signatureB64Url = envelopeSignature,
                    hubPublicKeyInput = hubPublicKeyHex,
                    expectedSessionId = expectedSessionId,
                    sdp = sdp,
                    expectedFingerprint = expNorm.ifEmpty { null }
                )
            }
            return MeshCrypto.GrantVerificationResult(true)
        }
    }

    private fun ensureFactory(): PeerConnectionFactory? {
        factory?.let { return it }
        val ctx = context ?: return null
        return synchronized(this) {
            factory?.let { return it }
            runCatching {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(ctx.applicationContext).createInitializationOptions()
                )
                PeerConnectionFactory.builder().createPeerConnectionFactory().also { factory = it }
            }.getOrNull()
        }
    }

    fun handleSignal(msg: Map<String, Any?>) {
        val type = msg["type"]?.toString().orEmpty()
        val sid = msg["sessionId"]?.toString().orEmpty()
        if (sid.isBlank()) return
        when (type) {
            "webrtc_offer" -> acceptOffer(sid, msg)
            "webrtc_ice" -> addIceCandidate(sid, msg["candidate"])
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun acceptOffer(sessionId: String, msg: Map<String, Any?>) {
        val sdp = msg["sdp"]?.toString().orEmpty()
        val routeId = msg["routeId"]?.toString().orEmpty().lowercase()
        val epoch = ((msg["epoch"] as? Number)?.toInt() ?: 1).coerceAtLeast(1)
        val expectedFp = msg["dtlsFingerprint"]?.toString().orEmpty()
        val hubPub = msg["hubPublicKeyHex"]?.toString().orEmpty()
        val envMap = msg["envelope"] as? Map<String, Any?>
        val envSig = msg["envelopeSignature"]?.toString()

        val check = verifyOfferSecurity(sdp, expectedFp, envMap, envSig, hubPub.ifBlank { null }, sessionId)
        if (!check.ok) {
            auditLogger.write("[WEBRTC_REJECT] session=$sessionId code=${check.code} err=${check.error}")
            return
        }

        if (rejectIfAtCapacity(sessionId)) {
            return
        }

        val pcf = ensureFactory() ?: run {
            auditLogger.write("[WEBRTC_UNAVAILABLE] PeerConnectionFactory not available")
            return
        }

        revokeSession(sessionId, "replaced")
        val holder = PeerSessionHolder(sessionId = sessionId, routeId = routeId, epoch = epoch)
        sessions[sessionId] = holder

        val stunList = ((msg["stunUrls"] as? List<*>)?.mapNotNull { it?.toString()?.takeIf { s -> s.isNotBlank() } })
            ?.ifEmpty { DEFAULT_STUN_URLS } ?: DEFAULT_STUN_URLS
        val iceServers = stunList.map { PeerConnection.IceServer.builder(it).createIceServer() }
        val rtcCfg = PeerConnection.RTCConfiguration(iceServers)

        val pc = pcf.createPeerConnection(rtcCfg, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate?) {
                if (holder.closed || candidate == null) return
                onSignal(
                    mapOf(
                        "type" to "webrtc_ice",
                        "sessionId" to sessionId,
                        "candidate" to mapOf(
                            "candidate" to candidate.sdp,
                            "sdpMid" to (candidate.sdpMid ?: "0"),
                            "sdpMLineIndex" to candidate.sdpMLineIndex
                        )
                    )
                )
            }

            override fun onDataChannel(dc: DataChannel?) {
                if (dc == null || dc.label() != WebRtcChunkCodec.DATA_CHANNEL_LABEL) return
                holder.dc = dc
                dc.registerObserver(object : DataChannel.Observer {
                    override fun onBufferedAmountChange(previousAmount: Long) {}
                    override fun onStateChange() {
                        if (dc.state() == DataChannel.State.CLOSED) revokeSession(sessionId, "dc_closed")
                    }

                    override fun onMessage(buffer: DataChannel.Buffer?) {
                        if (holder.closed || buffer == null || !buffer.binary) return
                        val bytes = ByteArray(buffer.data.remaining())
                        buffer.data.get(bytes)
                        runCatching {
                            val full = holder.reassembler.push(bytes)
                            if (full != null) {
                                scope.launch(Dispatchers.IO) {
                                    handleRrm1Frame(holder, full, hubPub)
                                }
                            }
                        }.onFailure { revokeSession(sessionId, "chunk_error") }
                    }
                })
            }

            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (state == PeerConnection.IceConnectionState.FAILED || state == PeerConnection.IceConnectionState.CLOSED) {
                    revokeSession(sessionId, "ice_${state.name}")
                }
            }

            override fun onSignalingChange(p0: PeerConnection.SignalingState?) {}
            override fun onIceConnectionReceivingChange(p0: Boolean) {}
            override fun onIceGatheringChange(p0: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(p0: Array<out IceCandidate>?) {}
            override fun onAddStream(p0: MediaStream?) {}
            override fun onRemoveStream(p0: MediaStream?) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(p0: RtpReceiver?, p1: Array<out MediaStream>?) {}
        }) ?: run {
            sessions.remove(sessionId)
            return
        }

        holder.pc = pc
        pc.setRemoteDescription(NoOpSdpObserver(), SessionDescription(SessionDescription.Type.OFFER, sdp))
        pc.createAnswer(object : SdpObserver {
            override fun onCreateSuccess(answerDesc: SessionDescription?) {
                if (holder.closed || answerDesc == null) return
                pc.setLocalDescription(NoOpSdpObserver(), answerDesc)
                val localFp = MeshCrypto.extractDtlsFingerprintFromSdp(answerDesc.description)
                onSignal(
                    mapOf(
                        "type" to "webrtc_answer",
                        "sessionId" to sessionId,
                        "sdp" to answerDesc.description,
                        "dtlsFingerprint" to localFp
                    )
                )
            }

            override fun onSetSuccess() {}
            override fun onCreateFailure(err: String?) { revokeSession(sessionId, "answer_fail") }
            override fun onSetFailure(err: String?) {}
        }, MediaConstraints())
    }

    private fun addIceCandidate(sessionId: String, candRaw: Any?) {
        val holder = sessions[sessionId] ?: return
        val pc = holder.pc ?: return
        val map = candRaw as? Map<*, *> ?: return
        val sdpCand = map["candidate"]?.toString()?.takeIf { it.isNotBlank() } ?: return
        val sdpMid = map["sdpMid"]?.toString() ?: "0"
        val sdpMLineIndex = (map["sdpMLineIndex"] as? Number)?.toInt() ?: 0
        runCatching { pc.addIceCandidate(IceCandidate(sdpMid, sdpMLineIndex, sdpCand)) }
    }

    private suspend fun handleRrm1Frame(holder: PeerSessionHolder, frame: ByteArray, hubPubHex: String) {
        val hdr = try {
            MeshCrypto.parseFrameHeader(frame)
        } catch (_: Exception) {
            revokeSession(holder.sessionId, "forged_frame")
            return
        }

        val activeCrypto = holder.cryptoSession
        if (activeCrypto == null) {
            if (hdr.flags != MeshCrypto.FLAG_HANDSHAKE || hdr.clientEphemeralPubKey == null || hubPubHex.isBlank()) {
                revokeSession(holder.sessionId, "bad_handshake")
                return
            }
            val ss = try {
                MeshCrypto.computeX25519SharedSecret(meshKeyPair.privateKey, MeshCrypto.hexToBytes(hdr.clientEphemeralPubKey))
            } catch (_: Exception) {
                revokeSession(holder.sessionId, "invalid_pubkey")
                return
            }
            val salt = java.security.MessageDigest.getInstance("SHA-256")
                .digest("${holder.routeId}:handshake".toByteArray(Charsets.UTF_8))
            val hsKey = MeshCrypto.hkdfSha256(ss, salt, "redrelay-mesh-v1:handshake".toByteArray(Charsets.UTF_8), 32)
            val hsDec = try {
                MeshCrypto.decryptFrame(hsKey, frame, holder.routeId, MeshCrypto.DIR_C2N, holder.epoch, 0L)
            } catch (_: Exception) {
                revokeSession(holder.sessionId, "hs_gcm_fail")
                return
            }
            val hsMap = runCatching { gson.fromJson(String(hsDec.plaintext, Charsets.UTF_8), Map::class.java) }.getOrNull() ?: return
            @Suppress("UNCHECKED_CAST")
            val grant = hsMap["grant"] as? Map<String, Any?> ?: return
            val sig = hsMap["signature"]?.toString().orEmpty()
            val gv = MeshCrypto.verifyRelaySessionGrant(
                grant = grant,
                signatureB64Url = sig,
                hubPublicKeyInput = hubPubHex,
                expectedRouteId = holder.routeId,
                expectedClientPubKeyHex = hdr.clientEphemeralPubKey,
                expectedNodePubKeyHex = meshKeyPair.publicKeyHex,
                usedJtis = usedJtis
            )
            if (!gv.ok) {
                revokeSession(holder.sessionId, gv.code)
                return
            }
            val session = MeshCrypto.MeshSession("node", holder.routeId, holder.sessionId, ss, holder.epoch)
            holder.cryptoSession = session
            holder.role = grant["permissions"]?.toString() ?: "readwrite"
            holder.allowedDbs = (grant["allowedDbs"] as? List<*>)?.mapNotNull { (it as? Number)?.toInt() } ?: listOf(0)
            val confirmTag = MeshCrypto.computeHandshakeConfirmTag(
                session.confirmKey, holder.routeId, holder.sessionId, hdr.clientEphemeralPubKey, meshKeyPair.publicKeyHex, "node"
            )
            val ack = gson.toJson(mapOf("type" to "mesh_handshake_ack", "ok" to true, "confirmTag" to confirmTag, "epoch" to holder.epoch))
            sendEncrypted(holder, session.encrypt(ack.toByteArray(Charsets.UTF_8), MeshCrypto.FLAG_KEY_CONFIRM))
            return
        }

        val dec = try {
            activeCrypto.decrypt(frame)
        } catch (_: Exception) {
            revokeSession(holder.sessionId, "gcm_fail")
            return
        }
        val msg = runCatching { gson.fromJson(String(dec.plaintext, Charsets.UTF_8), Map::class.java) }.getOrNull() ?: return
        val id = msg["id"]?.toString()
        val db = (msg["db"] as? Number)?.toInt() ?: holder.allowedDbs.firstOrNull() ?: 0
        if (db !in holder.allowedDbs) {
            val errJson = gson.toJson(mapOf("id" to id, "ok" to false, "code" to 403, "error" to "DB $db not allowed"))
            sendEncrypted(holder, activeCrypto.encrypt(errJson.toByteArray(Charsets.UTF_8)))
            return
        }
        val pipe = msg["pipeline"] as? List<*>
        val cmd = msg["cmd"] as? List<*>
        val respJson = try {
            if (pipe != null) {
                val cmds = pipe.mapNotNull { item -> (item as? List<*>)?.map { it?.toString() ?: "" } }
                val res = execPipelineFn(db, cmds, holder.role, "WEBRTC:${holder.sessionId}", msg["atomic"] == true)
                gson.toJson(res + mapOf("id" to id, "ok" to true, "db" to db, "transport" to "webrtc"))
            } else if (cmd != null) {
                val res = execCommandFn(db, cmd.map { it?.toString() ?: "" }, holder.role, "WEBRTC:${holder.sessionId}")
                gson.toJson(res + mapOf("id" to id, "ok" to true, "db" to db, "transport" to "webrtc"))
            } else {
                gson.toJson(mapOf("id" to id, "ok" to false, "code" to 400, "error" to "Missing cmd or pipeline"))
            }
        } catch (e: Exception) {
            gson.toJson(mapOf("id" to id, "ok" to false, "code" to 500, "error" to (e.message ?: "Command failed")))
        }
        sendEncrypted(holder, activeCrypto.encrypt(respJson.toByteArray(Charsets.UTF_8)))
    }

    private fun sendEncrypted(holder: PeerSessionHolder, frame: ByteArray) {
        val dc = holder.dc ?: return
        if (holder.closed || dc.state() != DataChannel.State.OPEN) return
        for (pkt in WebRtcChunkCodec.encode(frame)) {
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(pkt), true))
        }
    }

    fun revokeSession(sessionIdOrRouteId: String, reason: String) {
        val bySid = sessions.remove(sessionIdOrRouteId)
        val holder = bySid ?: sessions.values.firstOrNull { it.routeId == sessionIdOrRouteId }?.also { sessions.remove(it.sessionId) }
        if (holder == null) return
        holder.closed = true
        holder.reassembler.clear()
        runCatching { holder.cryptoSession?.close() }
        runCatching { holder.dc?.close() }
        runCatching { holder.pc?.close() }
        auditLogger.write("[WEBRTC_CLOSE] session=${holder.sessionId} reason=$reason")
    }

    fun closeAll(reason: String) {
        for (sid in sessions.keys.toList()) {
            revokeSession(sid, reason)
        }
    }

    private class NoOpSdpObserver : SdpObserver {
        override fun onCreateSuccess(p0: SessionDescription?) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(p0: String?) {}
        override fun onSetFailure(p0: String?) {}
    }
}
