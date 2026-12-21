(function () {
  "use strict";

  // ISO/IEC 18004 GF(256) tables (primitive polynomial 0x11d)
  var EXP = new Array(512);
  var LOG = new Array(256);
  var x = 1;
  for (var i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (var k = 255; k < 512; k++) EXP[k] = EXP[k - 255];

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGenPoly(deg) {
    var g = [1];
    for (var i = 0; i < deg; i++) {
      var ng = new Array(g.length + 1).fill(0);
      for (var j = 0; j < g.length; j++) {
        ng[j] ^= g[j];
        ng[j + 1] ^= gfMul(g[j], EXP[i]);
      }
      g = ng;
    }
    return g;
  }

  function rsEncode(data, ecLen) {
    var gen = rsGenPoly(ecLen);
    var msg = data.slice();
    for (var z = 0; z < ecLen; z++) msg.push(0);
    for (var i = 0; i < data.length; i++) {
      var coef = msg[i];
      if (coef !== 0) {
        for (var j = 1; j < gen.length; j++) {
          msg[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return msg.slice(data.length);
  }

  // [ecCodewordsPerBlock, group1Blocks, group1DataCW, group2Blocks, group2DataCW] for ECC Level M
  var EC_M_TABLE = {
    1:  [10, 1, 16, 0, 0],
    2:  [16, 1, 28, 0, 0],
    3:  [26, 1, 44, 0, 0],
    4:  [18, 2, 32, 0, 0],
    5:  [24, 2, 43, 0, 0],
    6:  [16, 4, 27, 0, 0],
    7:  [18, 4, 31, 0, 0],
    8:  [22, 2, 38, 2, 39],
    9:  [22, 3, 36, 2, 37],
    10: [26, 4, 43, 1, 44]
  };

  var ALIGN_POS = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50]
  };

  function bchDigit(d) {
    var n = 0;
    while (d !== 0) { n++; d >>>= 1; }
    return n;
  }

  function getFormatBits(maskId) {
    var data = maskId; // ECC Level M = 00 << 3
    var d = data << 10;
    var g = 0x537;
    while (bchDigit(d) - bchDigit(g) >= 0) {
      d ^= (g << (bchDigit(d) - bchDigit(g)));
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function getVersionBits(ver) {
    var d = ver << 12;
    var g = 0x1f25;
    while (bchDigit(d) - bchDigit(g) >= 0) {
      d ^= (g << (bchDigit(d) - bchDigit(g)));
    }
    return (ver << 12) | d;
  }

  function maskFn(m, r, c) {
    if (m === 0) return (r + c) % 2 === 0;
    if (m === 1) return r % 2 === 0;
    if (m === 2) return c % 3 === 0;
    if (m === 3) return (r + c) % 3 === 0;
    if (m === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    if (m === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
    if (m === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder === "function") {
      return Array.from(new TextEncoder().encode(str));
    }
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    return out;
  }

  function encodeMatrix(text) {
    var raw = utf8Bytes(String(text || ""));
    var ver = 0;
    for (var v = 1; v <= 10; v++) {
      var sp = EC_M_TABLE[v];
      var totCw = sp[1] * sp[2] + sp[3] * sp[4];
      var cb = v <= 9 ? 8 : 16;
      if (4 + cb + raw.length * 8 <= totCw * 8) { ver = v; break; }
    }
    if (!ver) return null;

    var spec = EC_M_TABLE[ver];
    var ecLen = spec[0], g1b = spec[1], g1d = spec[2], g2b = spec[3], g2d = spec[4];
    var totalDataCw = g1b * g1d + g2b * g2d;
    var countBits = ver <= 9 ? 8 : 16;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }

    pushBits(4, 4); // Byte mode indicator 0100
    pushBits(raw.length, countBits);
    for (var bi = 0; bi < raw.length; bi++) pushBits(raw[bi], 8);

    var maxBits = totalDataCw * 8;
    var term = Math.min(4, maxBits - bits.length);
    for (var t = 0; t < term; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var cw = [];
    for (var i = 0; i < bits.length; i += 8) {
      var byte = 0;
      for (var j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      cw.push(byte);
    }
    var padIdx = 0;
    while (cw.length < totalDataCw) {
      cw.push(padIdx % 2 === 0 ? 0xEC : 0x11);
      padIdx++;
    }

    var blocksD = [];
    var blocksE = [];
    var off = 0;
    for (var b1 = 0; b1 < g1b; b1++) {
      var d1 = cw.slice(off, off + g1d); off += g1d;
      blocksD.push(d1);
      blocksE.push(rsEncode(d1, ecLen));
    }
    for (var b2 = 0; b2 < g2b; b2++) {
      var d2 = cw.slice(off, off + g2d); off += g2d;
      blocksD.push(d2);
      blocksE.push(rsEncode(d2, ecLen));
    }

    var interleaved = [];
    var maxD = 0;
    for (var md = 0; md < blocksD.length; md++) {
      if (blocksD[md].length > maxD) maxD = blocksD[md].length;
    }
    for (var di = 0; di < maxD; di++) {
      for (var bd = 0; bd < blocksD.length; bd++) {
        if (di < blocksD[bd].length) interleaved.push(blocksD[bd][di]);
      }
    }
    for (var ei = 0; ei < ecLen; ei++) {
      for (var be = 0; be < blocksE.length; be++) interleaved.push(blocksE[be][ei]);
    }

    var size = ver * 4 + 17;
    var base = [];
    var reserved = [];
    for (var rr = 0; rr < size; rr++) {
      base.push(new Array(size).fill(-1));
      reserved.push(new Array(size).fill(false));
    }

    function setFn(r, c, val) {
      base[r][c] = val ? 1 : 0;
      reserved[r][c] = true;
    }

    function placeFinder(r0, c0) {
      for (var r = -1; r <= 7; r++) {
        for (var c = -1; c <= 7; c++) {
          var nr = r0 + r, nc = c0 + c;
          if (nr >= 0 && nr < size && nc >= 0 && nc < size) {
            var inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
            var isBorder = inOuter && (r === 0 || r === 6 || c === 0 || c === 6);
            var isCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
            setFn(nr, nc, isBorder || isCenter);
          }
        }
      }
    }

    placeFinder(0, 0);
    placeFinder(0, size - 7);
    placeFinder(size - 7, 0);

    var ap = ALIGN_POS[ver];
    for (var ai = 0; ai < ap.length; ai++) {
      for (var aj = 0; aj < ap.length; aj++) {
        var ar = ap[ai], ac = ap[aj];
        if (reserved[ar][ac]) continue;
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            setFn(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }

    for (var ti = 8; ti < size - 8; ti++) {
      if (!reserved[6][ti]) setFn(6, ti, ti % 2 === 0);
      if (!reserved[ti][6]) setFn(ti, 6, ti % 2 === 0);
    }

    setFn(size - 8, 8, true);

    for (var fi = 0; fi < 9; fi++) {
      if (!reserved[8][fi]) { reserved[8][fi] = true; base[8][fi] = 0; }
      if (!reserved[fi][8]) { reserved[fi][8] = true; base[fi][8] = 0; }
    }
    for (var fj = 0; fj < 8; fj++) {
      if (!reserved[8][size - 1 - fj]) { reserved[8][size - 1 - fj] = true; base[8][size - 1 - fj] = 0; }
      if (!reserved[size - 1 - fj][8]) { reserved[size - 1 - fj][8] = true; base[size - 1 - fj][8] = 0; }
    }

    if (ver >= 7) {
      var vbits = getVersionBits(ver);
      for (var vi = 0; vi < 18; vi++) {
        var vb = (vbits >>> vi) & 1;
        var vr = Math.floor(vi / 3);
        var vc = size - 11 + (vi % 3);
        setFn(vr, vc, vb);
        setFn(vc, vr, vb);
      }
    }

    var bitStream = [];
    for (var si = 0; si < interleaved.length; si++) {
      for (var sb = 7; sb >= 0; sb--) bitStream.push((interleaved[si] >>> sb) & 1);
    }

    var idx = 0;
    var inc = -1;
    var col = size - 1;
    var row = size - 1;
    while (col > 0) {
      if (col === 6) col--;
      while (row >= 0 && row < size) {
        for (var dc2 = 0; dc2 >= -1; dc2--) {
          var cc = col + dc2;
          if (!reserved[row][cc]) {
            base[row][cc] = idx < bitStream.length ? bitStream[idx] : 0;
            idx++;
          }
        }
        row += inc;
      }
      inc = -inc;
      row += inc;
      col -= 2;
    }

    function penalty(mat) {
      var score = 0;
      for (var r = 0; r < size; r++) {
        var run = 1;
        for (var c = 1; c < size; c++) {
          if (mat[r][c] === mat[r][c - 1]) {
            run++;
            if (run === 5) score += 3;
            else if (run > 5) score += 1;
          } else run = 1;
        }
      }
      for (var c2 = 0; c2 < size; c2++) {
        var run2 = 1;
        for (var r2 = 1; r2 < size; r2++) {
          if (mat[r2][c2] === mat[r2 - 1][c2]) {
            run2++;
            if (run2 === 5) score += 3;
            else if (run2 > 5) score += 1;
          } else run2 = 1;
        }
      }
      for (var r3 = 0; r3 < size - 1; r3++) {
        for (var c3 = 0; c3 < size - 1; c3++) {
          var val = mat[r3][c3];
          if (val === mat[r3][c3 + 1] && val === mat[r3 + 1][c3] && val === mat[r3 + 1][c3 + 1]) {
            score += 3;
          }
        }
      }
      return score;
    }

    var bestMat = null;
    var bestPen = 1e9;
    for (var m = 0; m < 8; m++) {
      var mat = base.map(function (rw) { return rw.slice(); });
      for (var mr = 0; mr < size; mr++) {
        for (var mc = 0; mc < size; mc++) {
          if (!reserved[mr][mc] && maskFn(m, mr, mc)) mat[mr][mc] ^= 1;
        }
      }
      var fb = getFormatBits(m);
      for (var fbi = 0; fbi < 15; fbi++) {
        var fbit = (fb >>> fbi) & 1;
        if (fbi < 6) mat[fbi][8] = fbit;
        else if (fbi < 8) mat[fbi + 1][8] = fbit;
        else mat[size - 15 + fbi][8] = fbit;

        if (fbi < 8) mat[8][size - fbi - 1] = fbit;
        else if (fbi < 9) mat[8][15 - fbi] = fbit;
        else mat[8][15 - fbi - 1] = fbit;
      }
      var pen = penalty(mat);
      if (pen < bestPen) { bestPen = pen; bestMat = mat; }
    }

    return bestMat;
  }

  function renderSvg(text, opts) {
    var o = opts || {};
    var mat = encodeMatrix(text);
    if (!mat) return "";
    var sz = mat.length;
    var margin = Math.max(2, Number(o.margin !== undefined ? o.margin : 3));
    var total = sz + margin * 2;
    var pxSize = Math.max(120, Math.min(360, Number(o.size || 200)));
    var dark = String(o.dark || "#0b0f19");
    var light = String(o.light || "#ffffff");

    var pathParts = [];
    for (var r = 0; r < sz; r++) {
      for (var c = 0; c < sz; c++) {
        if (mat[r][c] === 1) {
          pathParts.push("M" + (c + margin) + "," + (r + margin) + "h1v1h-1z");
        }
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + " " + total +
      '" width="' + pxSize + '" height="' + pxSize + '" shape-rendering="crispEdges" role="img" aria-label="UPI Payment QR Code">' +
      '<rect width="' + total + '" height="' + total + '" fill="' + light + '"/>' +
      '<path d="' + pathParts.join("") + '" fill="' + dark + '"/></svg>';
  }

  window.RedRelayQR = { encodeMatrix: encodeMatrix, renderSvg: renderSvg };
})();
