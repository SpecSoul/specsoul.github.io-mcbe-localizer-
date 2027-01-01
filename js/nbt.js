/* MCBE 存档汉化器 · NBT 层 (v2)
   基岩版存储 NBT：小端 + TAG_String 长度 int16 + 根标签带（空）名称。
   同时支持 Java 大端存储格式与基岩版网络格式（zigzag varint），便于对照与容错。
   含完整边界检查、深度限制、路径寻址与逐层写回。 */
(function (root) {
  'use strict';
  const M = root.MCBE = root.MCBE || {};
  const U = M.util;
  const N = M.nbt = {};

  const END=0,BYTE=1,SHORT=2,INT=3,LONG=4,FLOAT=5,DOUBLE=6,BYTE_ARRAY=7,STRING=8,LIST=9,COMPOUND=10,INT_ARRAY=11,LONG_ARRAY=12;
  N.T = { END,BYTE,SHORT,INT,LONG,FLOAT,DOUBLE,BYTE_ARRAY,STRING,LIST,COMPOUND,INT_ARRAY,LONG_ARRAY };
  N.typeName = t => ['End','Byte','Short','Int','Long','Float','Double','ByteArray','String','List','Compound','IntArray','LongArray'][t] || ('?' + t);
  N.VERSION = '2.0';

  const MAX_DEPTH = 512, MAX_ELEMENTS = 1 << 22;
  const DEF = { endian: 'little', network: false, strLen: 'i16', rootName: true, strict: true };
  function opts(o) { return Object.assign({}, DEF, o || {}); }

  /* tag = {t, v}；COMPOUND.v = {name: tag}；LIST.v = {et, items: [raw]} */
  class Reader {
    constructor(b, o, o2) { this.b = b; this.o = o || 0; this.op = opts(o2); this.le = this.op.endian === 'little'; }
    need(n) { if (this.o + n > this.b.length) throw new Error(`NBT 读取越界 @${this.o} 需要 ${n} 字节`); }
    u8() { this.need(1); return this.b[this.o++]; }
    i8() { const v = this.u8(); return v > 127 ? v - 256 : v; }
    i16() { this.need(2); const v = this.le ? U.getU16(this.b, this.o) : (this.b[this.o] << 8) | this.b[this.o + 1]; this.o += 2; return v > 32767 ? v - 65536 : v; }
    i32() { this.need(4); const v = this.le ? U.getI32(this.b, this.o) : (this.b[this.o] << 24) | (this.b[this.o+1] << 16) | (this.b[this.o+2] << 8) | this.b[this.o+3]; this.o += 4; return v; }
    f32() { this.need(4); const v = this.le ? U.getF32(this.b, this.o) : new DataView(this.b.buffer, this.b.byteOffset, this.b.byteLength).getFloat32(this.o, false); this.o += 4; return v; }
    f64() { this.need(8); const v = this.le ? U.getF64(this.b, this.o) : new DataView(this.b.buffer, this.b.byteOffset, this.b.byteLength).getFloat64(this.o, false); this.o += 8; return v; }
    i64() {
      this.need(8); const d = new DataView(this.b.buffer, this.b.byteOffset, this.b.byteLength);
      const v = d.getBigInt64(this.o, this.le); this.o += 8;
      return v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER) ? v : Number(v);
    }
    zig() {
      let v = 0n, shift = 0n, c;
      do { this.need(1); c = this.b[this.o++]; v |= BigInt(c & 0x7f) << shift; shift += 7n; } while (c & 0x80);
      v = (v >> 1n) ^ (-(v & 1n));
      return v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER) ? v : Number(v);
    }
    varLen() { let v = 0, shift = 0, c; do { this.need(1); c = this.b[this.o++]; v += (c & 0x7f) * Math.pow(2, shift); shift += 7; } while (c & 0x80); return v; }
    length() {
      if (this.op.strLen === 'varint') return this.varLen();
      /* 基岩版 TAG_String 长度是 2 字节小端；按无符号读，避免 >32767 字节的
         长书页/长命令被误判为负长度，导致后续 payload 整体错位 */
      this.need(2);
      const v = this.le ? U.getU16(this.b, this.o) : (this.b[this.o] << 8) | this.b[this.o + 1];
      this.o += 2;
      if (v > 1 << 24) throw new Error('NBT 字符串长度异常 ' + v);
      return v;
    }
    str() {
      const n = this.length(); this.need(n);
      const s = U.fromUtf8(this.b.subarray(this.o, this.o + n)); this.o += n; return s;
    }
    payload(t, depth) {
      if (depth > MAX_DEPTH) throw new Error('NBT 嵌套过深');
      switch (t) {
        case BYTE: return this.i8();
        case SHORT: return this.i16();
        case INT: return this.op.network ? this.zig() : this.i32();
        case LONG: return this.op.network ? this.zig() : this.i64();
        case FLOAT: return this.f32();
        case DOUBLE: return this.f64();
        case BYTE_ARRAY: { const n = this.op.network ? this.zig() : this.i32(); if (n < 0 || n > MAX_ELEMENTS) throw new Error('ByteArray 长度异常'); this.need(n); const v = this.b.slice(this.o, this.o + n); this.o += n; return v; }
        case STRING: return this.str();
        case LIST: {
          const et = this.u8(), n = this.op.network ? this.zig() : this.i32();
          if (n < 0 || n > MAX_ELEMENTS) throw new Error('List 长度异常');
          const items = []; for (let i = 0; i < n; i++) items.push(this.payload(et, depth + 1));
          return { et, items };
        }
        case COMPOUND: {
          const v = Object.create(null);
          for (;;) {
            const t = this.u8(); if (t === END) break;
            const name = this.str(); v[name] = { t, v: this.payload(t, depth + 1) };
          }
          return v;
        }
        case INT_ARRAY: {
          const n = this.op.network ? this.zig() : this.i32(); if (n < 0 || n > MAX_ELEMENTS) throw new Error('IntArray 长度异常');
          const a = new Int32Array(n); for (let i = 0; i < n; i++) a[i] = this.op.network ? this.zig() : this.i32(); return a;
        }
        case LONG_ARRAY: {
          const n = this.op.network ? this.zig() : this.i32(); if (n < 0 || n > MAX_ELEMENTS) throw new Error('LongArray 长度异常');
          const a = []; for (let i = 0; i < n; i++) a.push(this.op.network ? this.zig() : this.i64()); return a;
        }
        default: throw new Error('未知 NBT 标签类型 ' + t + ' @' + this.o);
      }
    }
    root() {
      const t = this.u8();
      const name = this.op.rootName ? this.str() : '';
      return { tag: { t, v: this.payload(t, 0) }, name, next: this.o };
    }
  }
  N.Reader = Reader;

  N.readRoots = function (b, o2) {
    const op = opts(o2), r = new Reader(b, 0, op), roots = [];
    while (r.o < b.length) {
      const before = r.o;
      try { roots.push(r.root()); } catch (e) { r.o = before; break; }
      if (r.o === before) break;
      if (op.strict && roots.length > 100000) break;
    }
    return { roots, consumed: r.o, trailing: b.length - r.o };
  };
  /* level.dat：8 字节头（格式版本 + NBT 长度），其后未压缩小端 NBT 根标签 */
  N.readLevelDat = function (b) {
    const version = U.getI32(b, 0), size = U.getI32(b, 4);
    if (size < 0 || 8 + size > b.length) return { version, size, tag: null, error: 'NBT 长度异常' };
    const r = new Reader(b.subarray(8, 8 + size), 0);
    return { version, size, tag: r.root().tag };
  };
  /* 格式嗅探：区分 小端存储 / 大端存储 / 网络格式 / zlib 包裹 / 非 NBT */
  N.sniff = function (b) {
    if (!b || !b.length) return { kind: 'empty' };
    if (b.length >= 2 && (b[0] & 0x0f) === 8 && (((b[0] << 8) | b[1]) % 31 === 0)) return { kind: 'zlib' };
    const t = b[0];
    if (t !== COMPOUND && t !== LIST) return { kind: 'unknown' };
    for (const cand of [
      { name: 'bedrock', endian: 'little', network: false, strLen: 'i16', rootName: true },
      { name: 'java', endian: 'big', network: false, strLen: 'u16be', rootName: true },
      { name: 'network', endian: 'little', network: true, strLen: 'varint', rootName: false }
    ]) {
      try {
        const r = new Reader(b, 0, cand);
        if (cand.name === 'java') { r.length = function () { this.need(2); const v = (this.b[this.o] << 8) | this.b[this.o + 1]; this.o += 2; return v; }; }
        const x = r.root();
        if (x.tag && x.tag.t === t && r.o <= b.length) return { kind: cand.name, name: x.name, endian: cand.endian, network: cand.network };
      } catch (e) { /* 试下一种 */ }
    }
    return { kind: 'unknown' };
  };

  class Writer {
    constructor(o2) { this.parts = []; this.op = opts(o2); this.le = this.op.endian === 'little'; }
    raw(a) { this.parts.push(a); }
    u8(v) { this.parts.push(new Uint8Array([v & 255])); }
    i8(v) { this.parts.push(new Uint8Array([v & 255])); }
    be16(v) { this.parts.push(new Uint8Array([(v >> 8) & 255, v & 255])); }
    i16(v) { this.parts.push(this.le ? new Uint8Array([v & 255, (v >> 8) & 255]) : new Uint8Array([(v >> 8) & 255, v & 255])); }
    i32(v) {
      if (this.le) { this.parts.push(U.u32(v)); return; }
      v = Number(v); this.parts.push(new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]));
    }
    f32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setFloat32(0, v, this.le); this.parts.push(a); }
    f64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, v, this.le); this.parts.push(a); }
    i64(v) { const x = typeof v === 'bigint' ? v : BigInt(v); const a = new Uint8Array(8); new DataView(a.buffer).setBigInt64(0, x, this.le); this.parts.push(a); }
    zig(v) {
      let x = typeof v === 'bigint' ? v : BigInt(v), u = x < 0n ? ((-x - 1n) << 1n) | 1n : x << 1n;
      const out = [];
      do { let c = Number(u & 127n); u >>= 7n; if (u) c |= 0x80; out.push(c); } while (u);
      this.parts.push(new Uint8Array(out));
    }
    varLen(v) { this.parts.push(U.writeVar(v)); }
    length(n) { if (this.op.strLen === 'varint') this.varLen(n); else this.parts.push(this.le ? U.u16(n & 0xffff) : new Uint8Array([(n >> 8) & 255, n & 255])); }
    str(s) {
      const b = U.utf8(s);
      if (b.length > 65535 && this.op.strLen !== 'varint') throw new Error('NBT 字符串过长');
      this.length(b.length); this.parts.push(b);
    }
    payload(t, v) {
      switch (t) {
        case BYTE: this.i8(v); break;
        case SHORT: this.i16(v); break;
        case INT: this.op.network ? this.zig(v) : this.i32(v); break;
        case LONG: this.op.network ? this.zig(v) : this.i64(v); break;
        case FLOAT: this.f32(v); break;
        case DOUBLE: this.f64(v); break;
        case BYTE_ARRAY: this.op.network ? this.zig(v.length) : this.i32(v.length); this.parts.push(new Uint8Array(v)); break;
        case STRING: this.str(v); break;
        case LIST:
          this.u8(v.et); this.op.network ? this.zig(v.items.length) : this.i32(v.items.length);
          for (const it of v.items) this.payload(v.et, it);
          break;
        case COMPOUND:
          for (const k of Object.keys(v)) { const g = v[k]; this.u8(g.t); this.str(k); this.payload(g.t, g.v); }
          this.u8(END);
          break;
        case INT_ARRAY:
          this.op.network ? this.zig(v.length) : this.i32(v.length);
          for (const x of v) this.op.network ? this.zig(x) : this.i32(x);
          break;
        case LONG_ARRAY:
          this.op.network ? this.zig(v.length) : this.i32(v.length);
          for (const x of v) this.op.network ? this.zig(x) : this.i64(x);
          break;
        default: throw new Error('无法序列化 NBT 类型 ' + t);
      }
    }
    root(tag) { this.u8(tag.t); if (this.op.rootName) this.str(''); this.payload(tag.t, tag.v); }
    bytes() { return U.concat(this.parts); }
  }
  N.Writer = Writer;
  N.writeRoots = function (roots, o2) { const w = new Writer(o2); for (const r of roots) w.root(r.tag || r); return w.bytes(); };
  N.writeTag = function (tag, o2) { const w = new Writer(o2); w.root(tag); return w.bytes(); };

  /* ---------------- 路径寻址 ---------------- */
  N.parsePath = function (path) {
    const out = [], re = /([^.[\]]+)|\[(\d+)\]/g; let m;
    while ((m = re.exec(path))) out.push(m[1] !== undefined ? { k: m[1] } : { i: +m[2] });
    return out;
  };
  N.pathString = function (path) {
    let s = '';
    for (let i = 0; i < path.length; i++) { const t = path[i]; if (t.i !== undefined) s += '[' + t.i + ']'; else s += (i ? '.' : '') + t.k; }
    return s;
  };
  N.walk = function (tag, cb, path) {
    path = path || [];
    cb(tag, path);
    if (tag.t === COMPOUND) for (const k of Object.keys(tag.v)) N.walk(tag.v[k], cb, path.concat([{ k }]));
    else if (tag.t === LIST) tag.v.items.forEach((it, i) => N.walk({ t: tag.v.et, v: it }, cb, path.concat([{ i }])));
  };
  /* 返回 {get, set}，set 会沿「合成标签链」逐层写回父 LIST.items，保证数组内文本可修改 */
  N.resolve = function (rootTag, path) {
    const segs = typeof path === 'string' ? N.parsePath(path) : path;
    const chain = []; let cur = rootTag;
    function commit(v) {
      let node = cur; node.v = v;
      for (let k = chain.length - 1; k >= 0; k--) {
        const c = chain[k];
        if (c.seg.i !== undefined) c.parent.v.items[c.seg.i] = node.v;
        node = c.parent;
      }
    }
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.k === '#json') {
        const obj = JSON.parse(cur.v);
        let node = obj;
        for (let j = i + 1; j < segs.length - 1; j++) {
          const t = segs[j]; node = t.k !== undefined ? node[t.k] : node[t.i];
          if (node === undefined || node === null) throw new Error('JSON 文本路径不存在');
        }
        const last = segs[segs.length - 1];
        const leaf = last.k !== undefined ? node[last.k] : node[last.i];
        return { get: () => leaf, set: v => { if (last.k !== undefined) node[last.k] = v; else node[last.i] = v; commit(JSON.stringify(obj)); } };
      }
      if (cur.t !== COMPOUND && cur.t !== LIST) throw new Error('NBT 路径越界');
      chain.push({ parent: cur, seg: s });
      cur = s.k !== undefined ? cur.v[s.k] : { t: cur.v.et, v: cur.v.items[s.i] };
      if (!cur) throw new Error('NBT 路径不存在: ' + N.pathString(segs));
    }
    return { get: () => cur.v, set: commit };
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
