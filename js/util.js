/* MCBE 存档汉化器 · 字节 / 压缩 / 容器基础层 (v2)
   零依赖。补齐：adler32、CRC32C 掩码还原、raw-deflate 与 zlib 编码器、
   原版 Huffman 解码、ZIP store/deflate 双写出、ZIP 路径穿越防护。 */
(function (root) {
  'use strict';
  const M = root.MCBE = root.MCBE || {};
  const U = M.util = {};
  U.VERSION = '2.0';

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: false });
  const dvOf = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

  U.utf8 = s => enc.encode(String(s));
  U.fromUtf8 = b => dec.decode(b);
  U.concat = function (arrs) {
    let n = 0; for (const a of arrs) n += a.length;
    const out = new Uint8Array(n); let p = 0;
    for (const a of arrs) { out.set(a, p); p += a.length; }
    return out;
  };
  U.eq = function (a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  U.hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  U.unhex = h => {
    const out = new Uint8Array(h.length >> 1);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  };
  U.u16 = n => new Uint8Array([n & 255, (n >>> 8) & 255]);
  U.u32 = n => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
  U.u64 = n => {
    const b = new Uint8Array(8); let v = BigInt(n);
    for (let i = 0; i < 8; i++) { b[i] = Number(v & 255n); v >>= 8n; }
    return b;
  };
  U.getU16 = (b, o) => (b[o] | (b[o + 1] << 8)) >>> 0;
  U.getU32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  U.getI32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
  U.getI16 = (b, o) => { const v = U.getU16(b, o); return v > 32767 ? v - 65536 : v; };
  U.getI8 = (b, o) => b[o] > 127 ? b[o] - 256 : b[o];
  U.getU64 = (b, o) => { const x = dvOf(b).getUint32(o, true); const y = dvOf(b).getUint32(o + 4, true); return x + y * 4294967296; };
  U.getF32 = (b, o) => dvOf(b).getFloat32(o, true);
  U.getF64 = (b, o) => dvOf(b).getFloat64(o, true);

  U.hash = function (s) {
    let h = 0x811c9dc5; const b = U.utf8(s);
    for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  };

  /* unsigned LEB128 varint（LevelDB / WriteBatch / BlockHandle）；大数走 BigInt 路径 */
  U.readVar = function (b, o) {
    let v = 0, shift = 0, c;
    do {
      if (o >= b.length) throw new Error('varint 越界');
      c = b[o++];
      if (shift < 53) v += (c & 0x7f) * Math.pow(2, shift);
      shift += 7;
    } while (c & 0x80);
    return [v, o];
  };
  U.writeVar = function (v) {
    const out = []; let x = Number(v);
    do { let c = x % 128; x = Math.floor(x / 128); if (x) c |= 0x80; out.push(c); } while (x);
    return new Uint8Array(out);
  };
  /* zigzag varint（基岩版网络 NBT 用） */
  U.readVarintZZ = function (b, o) {
    let v = 0n, shift = 0n, c;
    do { c = b[o++]; v |= BigInt(c & 0x7f) << shift; shift += 7n; } while (c & 0x80);
    v = (v >> 1n) ^ (-(v & 1n));
    return [Number(v), o];
  };

  /* CRC32 (IEEE) —— ZIP */
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  U.crc32 = function (b, seed) {
    let c = seed === undefined ? 0xffffffff : seed >>> 0;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  U.adler32 = function (b) {
    let a = 1, s = 0;
    for (let i = 0; i < b.length; i++) { a = (a + b[i]) % 65521; s = (s + a) % 65521; }
    return ((s << 16) | a) >>> 0;
  };
  /* CRC32C (Castagnoli) —— LevelDB 日志/表块；存储时做 mask，读取时 unmask */
  const crc32cTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0x82f63b78 ^ (c >>> 1)) : (c >>> 1); crc32cTable[n] = c >>> 0; }
  U.crc32c = function (b, seed) {
    let c = seed === undefined ? 0xffffffff : seed >>> 0;
    for (let i = 0; i < b.length; i++) c = crc32cTable[(c ^ b[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  U.maskCrc = c => (((c >>> 15) | (c << 17)) >>> 0) + 0xa282ead8 >>> 0;
  U.unmaskCrc = c => { const x = ((c - 0xa282ead8) >>> 0); return ((x >>> 17) | (x << 15)) >>> 0; };

  /* ---------------- raw DEFLATE 解码（puff 式 canonical Huffman，非 Map 查表） ---------------- */
  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
  const MAXBITS = 15, MAXLCODES = 286, MAXDCODES = 30, MAXCODES = MAXLCODES + MAXDCODES, FIXLCODES = 288;

  function Huffman(counts) {
    /* counts[len] = 该长度符号数；构造 canonical 解码表 */
    const left = new Int32Array(MAXBITS + 1); let code = 0;
    left[1] = 0;
    for (let len = 1; len <= MAXBITS; len++) { code = (code + counts[len - 1]) << 1; left[len] = code; }
    const off = new Int32Array(MAXBITS + 1), symbol = new Int32Array(320);
    let n = 0;
    for (let len = 1; len <= MAXBITS; len++) { off[len] = n; n += counts[len]; }
    this.counts = counts; this.symbol = symbol; this.off = off;
    this.fill = function (syms) {
      const next = new Int32Array(MAXBITS + 1);
      for (let i = 0; i < syms.length; i++) { const len = syms[i]; if (len) symbol[off[len] + next[len]++] = i; }
    };
    this.decode = function (getBits) {
      let code = 0, first = 0, index = 0;
      for (let len = 1; len <= MAXBITS; len++) {
        code |= getBits(1);
        const count = counts[len];
        if (code - first < count) return symbol[index + (code - first)];
        index += count; first = (first + count) << 1; code <<= 1;
      }
      throw new Error('inflate: 非法 Huffman 编码');
    };
  }
  U.inflateRaw = function (src) {
    let p = 0, bit = 0;
    let out = new Uint8Array(Math.max(4096, src.length * 3)), o = 0;
    function grow(extra) {
      if (o + extra <= out.length) return;
      let cap = out.length; while (cap < o + extra) cap *= 2;
      const n = new Uint8Array(cap); n.set(out.subarray(0, o)); out = n;
    }
    function bits(n) {
      let v = 0;
      for (let i = 0; i < n; i++) {
        if (p >= src.length) throw new Error('inflate: 数据意外结束');
        v |= ((src[p] >> bit) & 1) << i;
        if (++bit === 8) { bit = 0; p++; }
      }
      return v >>> 0;
    }
    const fixed = (() => {
      const c = new Int32Array(MAXBITS + 1); const lens = new Int32Array(FIXLCODES);
      for (let i = 0; i < 144; i++) lens[i] = 8;
      for (let i = 144; i < 256; i++) lens[i] = 9;
      for (let i = 256; i < 280; i++) lens[i] = 7;
      for (let i = 280; i < FIXLCODES; i++) lens[i] = 8;
      for (const l of lens) c[l]++;
      const h = new Huffman(c); h.fill(lens);
      const dc = new Int32Array(MAXBITS + 1); dc[5] = 30;
      const d = new Huffman(dc); d.fill(new Int32Array(30).fill(5));
      return [h, d];
    })();
    let last = 0;
    while (!last) {
      last = bits(1); const type = bits(2);
      if (type === 0) { // stored：先对齐字节
        if (bit) { bit = 0; p++; }
        if (p + 4 > src.length) throw new Error('inflate: stored 块头截断');
        const len = U.getU16(src, p), nlen = U.getU16(src, p + 2);
        if ((len ^ 0xffff) !== nlen) throw new Error('inflate: stored 块长度校验失败');
        p += 4;
        if (p + len > src.length) throw new Error('inflate: stored 块数据截断');
        grow(len); out.set(src.subarray(p, p + len), o); o += len; p += len;
        continue;
      }
      if (type !== 1 && type !== 2) throw new Error('inflate: 非法块类型 ' + type);
      let lit = fixed[0], dist = fixed[1];
      if (type === 2) {
        const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
        if (nlen > MAXLCODES || ndist > MAXDCODES) throw new Error('inflate: 码表过大');
        const clens = new Int32Array(19);
        for (let i = 0; i < ncode; i++) clens[CL_ORDER[i]] = bits(3);
        const cc = new Int32Array(MAXBITS + 1); for (const l of clens) cc[l]++;
        const ch = new Huffman(cc); ch.fill(clens);
        const lens = new Int32Array(nlen + ndist); let idx = 0, prev = 0;
        while (idx < lens.length) {
          const s = ch.decode(bits);
          if (s < 16) { prev = s; lens[idx++] = s; }
          else {
            let n, v = 0;
            if (s === 16) { if (!idx) throw new Error('inflate: 无前置长度'); n = bits(2) + 3; v = prev; }
            else if (s === 17) n = bits(3) + 3;
            else n = bits(7) + 11;
            while (n-- && idx < lens.length) lens[idx++] = v;
          }
        }
        const lc = new Int32Array(MAXBITS + 1), dc = new Int32Array(MAXBITS + 1);
        for (let i = 0; i < nlen; i++) lc[lens[i]]++;
        for (let i = nlen; i < lens.length; i++) dc[lens[i]]++;
        lit = new Huffman(lc); lit.fill(lens.subarray(0, nlen));
        dist = new Huffman(dc); dist.fill(lens.subarray(nlen));
      }
      for (;;) {
        const s = lit.decode(bits);
        if (s < 256) { grow(1); out[o++] = s; }
        else if (s === 256) break;
        else {
          const li = s - 257; if (li >= 29) throw new Error('inflate: 非法长度码');
          const len = LEN_BASE[li] + bits(LEN_EXTRA[li]);
          const ds = dist.decode(bits); if (ds >= 30) throw new Error('inflate: 非法距离码');
          const d = DIST_BASE[ds] + bits(DIST_EXTRA[ds]);
          if (d > o) throw new Error('inflate: 回溯距离越界');
          grow(len);
          for (let i = 0; i < len; i++) { out[o] = out[o - d]; o++; }
        }
      }
    }
    return out.subarray(0, o);
  };
  U.inflateZlib = function (b) {
    if (b.length >= 6 && (b[0] & 0x0f) === 8 && (((b[0] << 8) | b[1]) % 31 === 0)) return U.inflateRaw(b.subarray(2, b.length - 4));
    return U.inflateRaw(b);
  };

  /* ---------------- DEFLATE 编码（stored 块；零风险合法流，供 zlib 包装值回写 / ZIP 使用） ---------------- */
  U.deflateRawStored = function (data) {
    const parts = []; let p = 0;
    if (!data.length) return new Uint8Array([1, 0, 0, 255, 255]);
    while (p < data.length) {
      const n = Math.min(65535, data.length - p), final = p + n >= data.length ? 1 : 0;
      parts.push(new Uint8Array([final]), U.u16(n), U.u16(n ^ 0xffff), data.subarray(p, p + n));
      p += n;
    }
    return U.concat(parts);
  };
  U.deflateZlib = function (data) {
    const a = U.adler32(data);
    return U.concat([new Uint8Array([0x78, 0x01]), U.deflateRawStored(data),
      new Uint8Array([(a >>> 24) & 255, (a >>> 16) & 255, (a >>> 8) & 255, a & 255])]);
  };

  /* Snappy 原始块（LevelDB 压缩类型 1） */
  U.snappy = function (src) {
    let p = 0; const r = U.readVar(src, p); const len = r[0]; p = r[1];
    const out = new Uint8Array(len); let o = 0;
    while (p < src.length && o < len) {
      const tag = src[p++], type = tag & 3;
      if (type === 0) {
        let n = tag >>> 2;
        if (n < 60) n += 1;
        else { const cnt = n - 59; n = 0; for (let i = 0; i < cnt; i++) n += src[p++] * Math.pow(2, 8 * i); n += 1; }
        if (p + n > src.length || o + n > len) throw new Error('snappy: 字面量越界');
        out.set(src.subarray(p, p + n), o); o += n; p += n;
      } else {
        let length, offset;
        if (type === 1) { length = 4 + ((tag >>> 2) & 7); offset = ((tag >>> 5) << 8) | src[p++]; }
        else if (type === 2) { length = 1 + (tag >>> 2); offset = src[p] | (src[p + 1] << 8); p += 2; }
        else { length = 1 + (tag >>> 2); offset = U.getU32(src, p); p += 4; }
        if (offset <= 0 || offset > o || o + length > len) throw new Error('snappy: 非法回溯');
        for (let i = 0; i < length; i++) { out[o] = out[o - offset]; o++; }
      }
    }
    return out;
  };
  U.decompressBlock = function (b, type) {
    if (type === 0) return b;
    if (type === 1) return U.snappy(b);
    if (type === 2) return U.inflateZlib(b);
    if (type === 4) return U.inflateRaw(b);
    throw new Error('未知 LevelDB 块压缩类型: ' + type);
  };
  U.compressBlock = function (b, type) {
    if (type === 0) return b;
    if (type === 2) return U.deflateZlib(b);
    if (type === 4) return U.deflateRawStored(b);
    throw new Error('暂不支持写出压缩类型 ' + type);
  };

  /* ---------------- ZIP 读 / 写 ---------------- */
  const cleanZipName = n => n.replace(/\\/g, '/').replace(/^(\.\.\/|\/)+/, '').replace(/\/\.\.\//g, '/');
  U.zipRead = function (buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
      if (U.getU32(buf, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP / mcworld 文件');
    if (U.getU16(buf, eocd + 10) === 0xffff || U.getU32(buf, eocd + 16) === 0xffffffff) throw new Error('暂不支持 ZIP64 压缩包，请用文件夹方式载入');
    const count = U.getU16(buf, eocd + 10), cdOff = U.getU32(buf, eocd + 16);
    const files = [], skipped = []; let p = cdOff;
    for (let i = 0; i < count; i++) {
      if (p + 46 > buf.length || U.getU32(buf, p) !== 0x02014b50) break;
      const method = U.getU16(buf, p + 10), csize = U.getU32(buf, p + 20);
      const nlen = U.getU16(buf, p + 28), xlen = U.getU16(buf, p + 30), clen = U.getU16(buf, p + 32);
      const off = U.getU32(buf, p + 42);
      const name = cleanZipName(U.fromUtf8(buf.subarray(p + 46, p + 46 + nlen)));
      p += 46 + nlen + xlen + clen;
      if (name.endsWith('/') || name.startsWith('__MACOSX')) continue;
      const ln = U.getU16(buf, off + 26), lx = U.getU16(buf, off + 28);
      const start = off + 30 + ln + lx;
      const raw = buf.subarray(start, start + csize);
      let data;
      if (method === 0) data = raw.slice();
      else if (method === 8) data = U.inflateRaw(raw);
      else { skipped.push(name + ' (method ' + method + ')'); continue; }
      files.push({ name, data });
    }
    files.skipped = skipped;
    return files;
  };
  U.zipWrite = function (files, opts) {
    opts = opts || {};
    const method = opts.method === 8 ? 8 : 0;
    const locals = [], centrals = []; let off = 0;
    const now = new Date();
    const dtime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
    const ddate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
    for (const f of files) {
      const name = U.utf8(cleanZipName(f.name)), data = f.data;
      const payload = method === 8 ? U.deflateRawStored(data) : data;
      const crc = U.crc32(data);
      const lh = new Uint8Array(30 + name.length), lv = dvOf(lh);
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, method, true); lv.setUint16(10, dtime, true); lv.setUint16(12, ddate, true);
      lv.setUint32(14, crc, true); lv.setUint32(18, payload.length, true); lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true); lv.setUint16(28, 0, true);
      lh.set(name, 30);
      locals.push(lh, payload);
      const ch = new Uint8Array(46 + name.length), cv = dvOf(ch);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true); cv.setUint16(10, method, true); cv.setUint16(12, dtime, true); cv.setUint16(14, ddate, true);
      cv.setUint32(16, crc, true); cv.setUint32(20, payload.length, true); cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, off, true);
      ch.set(name, 46);
      centrals.push(ch);
      off += lh.length + payload.length;
    }
    const cd = U.concat(centrals), eocd = new Uint8Array(22), ev = dvOf(eocd);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
    ev.setUint32(12, cd.length, true); ev.setUint32(16, off, true);
    return U.concat([...locals, cd, eocd]);
  };

  /* 系统保存层统一入口（showSaveFilePicker 为主，系统下载管理器兜底） */
  U.download = function (data, name, mime) {
    if (typeof Save !== 'undefined' && Save && typeof Save.save === 'function') {
      return Save.save(data, name, mime);
    }
    const blob = new Blob([data], { type: mime || 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return { ok: true, via: 'anchor', path: '系统下载目录/' + name, size: blob.size };
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
