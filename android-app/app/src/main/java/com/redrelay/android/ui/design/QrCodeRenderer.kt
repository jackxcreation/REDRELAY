package com.redrelay.android.ui.design

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Pure Kotlin ISO/IEC 18004 QR Code Version 1–10 (ECC Level M, Byte Mode) encoder.
 * Mirrors central-hub/public/redrelay-qr.js with zero third-party native dependencies.
 */
object QrCodeEncoder {

    private val GF_EXP = IntArray(512)
    private val GF_LOG = IntArray(256)

    init {
        var x = 1
        for (i in 0 until 255) {
            GF_EXP[i] = x
            GF_LOG[x] = i
            x = x shl 1
            if ((x and 0x100) != 0) x = x xor 0x11d
        }
        for (i in 255 until 512) {
            GF_EXP[i] = GF_EXP[i - 255]
        }
    }

    private fun gfMul(a: Int, b: Int): Int =
        if (a == 0 || b == 0) 0 else GF_EXP[GF_LOG[a] + GF_LOG[b]]

    private fun rsGenPoly(deg: Int): IntArray {
        var poly = intArrayOf(1)
        for (i in 0 until deg) {
            val next = IntArray(poly.size + 1)
            val root = GF_EXP[i]
            for (j in poly.indices) {
                next[j] = next[j] xor poly[j]
                next[j + 1] = next[j + 1] xor gfMul(poly[j], root)
            }
            poly = next
        }
        return poly
    }

    private fun rsEncode(data: IntArray, ecLen: Int): IntArray {
        val gen = rsGenPoly(ecLen)
        val res = IntArray(data.size + ecLen)
        System.arraycopy(data, 0, res, 0, data.size)
        for (i in data.indices) {
            val coef = res[i]
            if (coef != 0) {
                for (j in gen.indices) {
                    res[i + j] = res[i + j] xor gfMul(gen[j], coef)
                }
            }
        }
        return res.copyOfRange(data.size, data.size + ecLen)
    }

    private data class EcMSpec(
        val totalDataCodewords: Int,
        val ecPerBlock: Int,
        val g1Blocks: Int,
        val g1Data: Int,
        val g2Blocks: Int,
        val g2Data: Int
    )

    private val EC_M_TABLE = arrayOf(
        EcMSpec(0, 0, 0, 0, 0, 0),
        EcMSpec(16, 10, 1, 16, 0, 0),
        EcMSpec(28, 16, 1, 28, 0, 0),
        EcMSpec(44, 26, 1, 44, 0, 0),
        EcMSpec(64, 18, 2, 32, 0, 0),
        EcMSpec(86, 24, 2, 43, 0, 0),
        EcMSpec(108, 16, 4, 27, 0, 0),
        EcMSpec(124, 18, 4, 31, 0, 0),
        EcMSpec(154, 22, 2, 38, 2, 39),
        EcMSpec(182, 22, 3, 36, 2, 37),
        EcMSpec(216, 26, 4, 43, 1, 44)
    )

    private val ALIGN_POS = arrayOf(
        intArrayOf(),
        intArrayOf(),
        intArrayOf(6, 18),
        intArrayOf(6, 22),
        intArrayOf(6, 26),
        intArrayOf(6, 30),
        intArrayOf(6, 34),
        intArrayOf(6, 22, 38),
        intArrayOf(6, 24, 42),
        intArrayOf(6, 26, 46),
        intArrayOf(6, 28, 50)
    )

    private fun bchFormatBits(data5: Int): Int {
        var d = data5 shl 10
        val poly = 0x537
        for (i in 4 downTo 0) {
            if (((d ushr (i + 10)) and 1) != 0) d = d xor (poly shl i)
        }
        return ((data5 shl 10) or d) xor 0x5412
    }

    private fun bchVersionBits(ver: Int): Int {
        var d = ver shl 12
        val poly = 0x1f25
        for (i in 5 downTo 0) {
            if (((d ushr (i + 12)) and 1) != 0) d = d xor (poly shl i)
        }
        return (ver shl 12) or d
    }

    private fun maskBit(maskId: Int, r: Int, c: Int): Boolean = when (maskId) {
        0 -> (r + c) % 2 == 0
        1 -> r % 2 == 0
        2 -> c % 3 == 0
        3 -> (r + c) % 3 == 0
        4 -> ((r / 2) + (c / 3)) % 2 == 0
        5 -> ((r * c) % 2 + (r * c) % 3) == 0
        6 -> (((r * c) % 2 + (r * c) % 3) % 2) == 0
        7 -> (((r + c) % 2 + (r * c) % 3) % 2) == 0
        else -> false
    }

    fun encodeMatrix(text: String): Array<BooleanArray>? {
        val bytes = text.toByteArray(Charsets.UTF_8)
        var ver = 1
        while (ver <= 10) {
            val spec = EC_M_TABLE[ver]
            val capBits = spec.totalDataCodewords * 8
            val headerBits = 4 + (if (ver >= 10) 16 else 8)
            if (headerBits + bytes.size * 8 <= capBits) break
            ver++
        }
        if (ver > 10) return null

        val spec = EC_M_TABLE[ver]
        val bits = ArrayList<Int>(spec.totalDataCodewords * 8)
        fun pushBits(v: Int, count: Int) {
            for (i in count - 1 downTo 0) bits.add((v ushr i) and 1)
        }
        pushBits(0b0100, 4) // Byte mode
        pushBits(bytes.size, if (ver >= 10) 16 else 8)
        for (b in bytes) pushBits(b.toInt() and 0xFF, 8)
        val maxBits = spec.totalDataCodewords * 8
        for (i in 0 until 4) {
            if (bits.size < maxBits) bits.add(0)
        }
        while (bits.size % 8 != 0 && bits.size < maxBits) bits.add(0)
        val padBytes = intArrayOf(0xEC, 0x11)
        var padIdx = 0
        while (bits.size < maxBits) {
            pushBits(padBytes[padIdx % 2], 8)
            padIdx++
        }

        val dataCw = IntArray(spec.totalDataCodewords)
        for (i in dataCw.indices) {
            var v = 0
            for (b in 0 until 8) v = (v shl 1) or bits[i * 8 + b]
            dataCw[i] = v
        }

        val dataBlocks = ArrayList<IntArray>()
        val ecBlocks = ArrayList<IntArray>()
        var offset = 0
        repeat(spec.g1Blocks) {
            val blk = dataCw.copyOfRange(offset, offset + spec.g1Data)
            offset += spec.g1Data
            dataBlocks.add(blk)
            ecBlocks.add(rsEncode(blk, spec.ecPerBlock))
        }
        repeat(spec.g2Blocks) {
            val blk = dataCw.copyOfRange(offset, offset + spec.g2Data)
            offset += spec.g2Data
            dataBlocks.add(blk)
            ecBlocks.add(rsEncode(blk, spec.ecPerBlock))
        }

        val interleaved = ArrayList<Int>(spec.totalDataCodewords + ecBlocks.size * spec.ecPerBlock)
        val maxDataLen = maxOf(spec.g1Data, spec.g2Data)
        for (i in 0 until maxDataLen) {
            for (blk in dataBlocks) {
                if (i < blk.size) interleaved.add(blk[i])
            }
        }
        for (i in 0 until spec.ecPerBlock) {
            for (ec in ecBlocks) interleaved.add(ec[i])
        }

        val streamBits = IntArray(interleaved.size * 8)
        for (i in interleaved.indices) {
            val byteVal = interleaved[i]
            for (b in 0 until 8) {
                streamBits[i * 8 + b] = (byteVal ushr (7 - b)) and 1
            }
        }

        val size = ver * 4 + 17
        val base = Array(size) { IntArray(size) { -1 } }
        val reserved = Array(size) { BooleanArray(size) }

        fun setFn(r: Int, c: Int, dark: Boolean) {
            if (r in 0 until size && c in 0 until size) {
                base[r][c] = if (dark) 1 else 0
                reserved[r][c] = true
            }
        }

        fun placeFinder(top: Int, left: Int) {
            for (r in -1..7) {
                for (c in -1..7) {
                    val rr = top + r
                    val cc = left + c
                    if (rr !in 0 until size || cc !in 0 until size) continue
                    val inBox = r in 0..6 && c in 0..6
                    val dark = inBox && (r == 0 || r == 6 || c == 0 || c == 6 || (r in 2..4 && c in 2..4))
                    setFn(rr, cc, dark)
                }
            }
        }
        placeFinder(0, 0)
        placeFinder(0, size - 7)
        placeFinder(size - 7, 0)

        val align = ALIGN_POS[ver]
        for (ar in align) {
            for (ac in align) {
                if (reserved[ar][ac]) continue
                for (r in -2..2) {
                    for (c in -2..2) {
                        val dark = (maxOf(kotlin.math.abs(r), kotlin.math.abs(c)) != 1)
                        setFn(ar + r, ac + c, dark)
                    }
                }
            }
        }

        for (i in 8 until size - 8) {
            if (!reserved[6][i]) setFn(6, i, i % 2 == 0)
            if (!reserved[i][6]) setFn(i, 6, i % 2 == 0)
        }
        setFn(size - 8, 8, true)

        for (i in 0 until 9) {
            if (!reserved[8][i]) reserved[8][i] = true
            if (!reserved[i][8]) reserved[i][8] = true
        }
        for (i in 0 until 8) {
            reserved[8][size - 1 - i] = true
            if (i < 7) reserved[size - 1 - i][8] = true
        }

        if (ver >= 7) {
            val vb = bchVersionBits(ver)
            for (i in 0 until 18) {
                val bit = ((vb ushr i) and 1) == 1
                val a = i / 3
                val b = i % 3
                setFn(a, size - 11 + b, bit)
                setFn(size - 11 + b, a, bit)
            }
        }

        var bitIdx = 0
        var col = size - 1
        var dirUp = true
        while (col > 0) {
            if (col == 6) col--
            for (step in 0 until size) {
                val r = if (dirUp) size - 1 - step else step
                for (dc in 0..1) {
                    val c = col - dc
                    if (!reserved[r][c]) {
                        val bit = if (bitIdx < streamBits.size) streamBits[bitIdx++] else 0
                        base[r][c] = bit
                    }
                }
            }
            dirUp = !dirUp
            col -= 2
        }

        fun applyFormat(mat: Array<BooleanArray>, maskId: Int) {
            // ISO 18004 ECC Level M = 00 << 3
            val fmt = bchFormatBits((0b00 shl 3) or maskId)
            for (fbi in 0 until 15) {
                val dark = ((fmt ushr fbi) and 1) == 1
                // Copy 1: vertical column 8 (top -> bottom)
                if (fbi < 6) mat[fbi][8] = dark
                else if (fbi < 8) mat[fbi + 1][8] = dark
                else mat[size - 15 + fbi][8] = dark

                // Copy 2: horizontal row 8 (right -> left)
                if (fbi < 8) mat[8][size - fbi - 1] = dark
                else if (fbi < 9) mat[8][15 - fbi] = dark
                else mat[8][15 - fbi - 1] = dark
            }
        }

        fun penalty(mat: Array<BooleanArray>): Int {
            var p = 0
            for (r in 0 until size) {
                var run = 1
                for (c in 1 until size) {
                    if (mat[r][c] == mat[r][c - 1]) run++ else {
                        if (run >= 5) p += 3 + (run - 5)
                        run = 1
                    }
                }
                if (run >= 5) p += 3 + (run - 5)
            }
            for (c in 0 until size) {
                var run = 1
                for (r in 1 until size) {
                    if (mat[r][c] == mat[r - 1][c]) run++ else {
                        if (run >= 5) p += 3 + (run - 5)
                        run = 1
                    }
                }
                if (run >= 5) p += 3 + (run - 5)
            }
            for (r in 0 until size - 1) {
                for (c in 0 until size - 1) {
                    val v = mat[r][c]
                    if (mat[r][c + 1] == v && mat[r + 1][c] == v && mat[r + 1][c + 1] == v) p += 3
                }
            }
            return p
        }

        var bestPenalty = Int.MAX_VALUE
        var bestMat: Array<BooleanArray>? = null
        for (m in 0..7) {
            val cand = Array(size) { r ->
                BooleanArray(size) { c ->
                    val v = base[r][c] == 1
                    if (!reserved[r][c] && maskBit(m, r, c)) !v else v
                }
            }
            applyFormat(cand, m)
            val score = penalty(cand)
            if (score < bestPenalty) {
                bestPenalty = score
                bestMat = cand
            }
        }
        return bestMat
    }
}

@Composable
fun QrCodeCanvas(
    payload: String,
    modifier: Modifier = Modifier,
    size: Dp = 176.dp,
    darkColor: Color = Color(0xFF0B0F19),
    lightColor: Color = Color.White
) {
    val matrix = remember(payload) { QrCodeEncoder.encodeMatrix(payload) } ?: return
    Box(
        modifier = modifier
            .size(size)
            .clip(RrShapes.small)
            .background(lightColor)
            .padding(10.dp)
    ) {
        Canvas(modifier = Modifier.size(size - 20.dp)) {
            val n = matrix.size
            val modSize = this.size.minDimension / n.toFloat()
            for (r in 0 until n) {
                for (c in 0 until n) {
                    if (matrix[r][c]) {
                        drawRect(
                            color = darkColor,
                            topLeft = Offset(c * modSize, r * modSize),
                            size = Size(modSize + 0.35f, modSize + 0.35f)
                        )
                    }
                }
            }
        }
    }
}
