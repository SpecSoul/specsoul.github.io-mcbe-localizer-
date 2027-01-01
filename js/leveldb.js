/* MCBE 存档汉化器 · LevelDB (Mojang 变体) 层 (v2)
   读取：.ldb/.sst（前缀压缩 + restart + 过滤器元索引 + CRC32C 校验）、
         MANIFEST VersionEdit、WAL 32KiB 分块记录、WriteBatch。
   写出：原版风格的 sstable 构建器 + 可被引擎直接重放的 WAL 补丁。
   压缩类型 0 none / 1 snappy / 2 zlib / 4 raw-deflate（现代基岩版用 4）。 */
(function (root) {
  'use strict';
  const M = root.MCBE = root.MCBE || {};
  const U = M.util;
  const L = M.leveldb = {};
  L.VERSION = '2.0';
  const BLOCK = 32768, HEADER = 7, FOOTER = 48, MAGIC = 0xdb4775248b80fb57n;
  const RESTART_INTERVAL = 16;

  function readHandle(b, o) {
    let off, size; [off, o] = U.readVar(b, o); [size, o] = U.readVar(b, o);
    return { off, size, next: o };
  }
  function handleBytes(off, size) { return U.concat([U.writeVar(off), U.writeVar(size)]); }
  /* 块 trailer = [type:1][crc:4]。不同 LevelDB/Mojang 版本对 crc 是否 Mask、
     甚至用 CRC32 还是 CRC32C 都有差异，因此这里只做「识别」，默认不因校验值
     不同而丢弃整块 —— 丢块会直接导致键值全空。CRC 不匹配仅作为诊断信号。 */
  function checkBlockCrc(buf, h, type, raw) {
    if (h.off + h.size + 5 > buf.length) return 'missing';
    const want = U.getU32(buf, h.off + h.size + 1);
    const body = U.concat([new Uint8Array([type]), raw]);
    const c32c = U.crc32c(body), c32 = U.crc32(body);
    if (want === c32c || want === U.maskCrc(c32c) || want === c32 || want === U.maskCrc(c32)) return 'ok';
    return 'mismatch';
  }
  L.crcWarnings = [];
  function blockContents(buf, h, strict) {
    if (h.off < 0 || h.off + h.size > buf.length) throw new Error('BlockHandle 越界');
    const raw = buf.subarray(h.off, h.off + h.size);
    const type = buf[h.off + h.size];
    if (type === undefined) throw new Error('缺少块压缩类型字节');
    if (type !== 0 && type !== 1 && type !== 2 && type !== 4) throw new Error('未知块压缩类型 ' + type);
    const crc = checkBlockCrc(buf, h, type, raw);
    if (crc === 'mismatch') {
      if (strict) throw new Error('块 CRC 校验失败（可能为非标准 CRC 实现）');
      if (L.crcWarnings.length < 200) L.crcWarnings.push(`块 @${h.off} CRC 不匹配`);
    }
    return U.decompressBlock(raw, type);
  }
  /* 前缀压缩条目：varint(shared) varint(non_shared) varint(value_len) key_delta value */
  function readEntries(block) {
    if (block.length < 4) throw new Error('LevelDB 块过短');
    const n = U.getU32(block, block.length - 4);
    const restartOff = block.length - 4 - 4 * n;
    if (restartOff < 0 || n > 1000000) throw new Error('LevelDB 块 restart 数组损坏');
    const out = []; let p = 0, key = new Uint8Array(0);
    while (p < restartOff) {
      let shared, nshared, vlen;
      try {
        [shared, p] = U.readVar(block, p); [nshared, p] = U.readVar(block, p); [vlen, p] = U.readVar(block, p);
      } catch (e) { break; }  // 尾部乱码：保留前面已解出的条目
      if (shared > key.length || p + nshared + vlen > restartOff)
        break;  // 单条目损坏不牵连整块
      const nk = new Uint8Array(shared + nshared);
      nk.set(key.subarray(0, shared)); nk.set(block.subarray(p, p + nshared), shared);
      p += nshared;
      const value = block.slice(p, p + vlen); p += vlen;
      key = nk;
      out.push({ key, value });
    }
    return out;
  }
  /* 返回 [{key: 用户键, value, seq, type}]，type 0=删除 1=值 */
  L.readTable = function (buf, opts) {
    opts = opts || {}; const strict = opts.strict === true;   // 默认宽容：真实存档 CRC 实现存在差异
    if (buf.length < FOOTER) throw new Error('LevelDB 表文件过短');
    const footer = buf.subarray(buf.length - FOOTER);
    const magic = new DataView(footer.buffer, footer.byteOffset, footer.byteLength).getBigUint64(40, true);
    if (magic !== MAGIC && strict) throw new Error('表 footer magic 不匹配');
    const mh = readHandle(footer, 0), ih = readHandle(footer, mh.next);
    const index = blockContents(buf, ih, strict);
    const out = [];
    for (const e of readEntries(index)) {
      let h, data;
      try { h = readHandle(e.value, 0); data = blockContents(buf, h, strict); }
      catch (err) { if (strict) throw err; continue; }   // 坏块跳过，其余照常读
      for (const ent of readEntries(data)) {
        if (ent.key.length < 8) continue;
        const packed = U.getU64(ent.key, ent.key.length - 8);
        const type = packed % 256, seq = Math.floor(packed / 256);
        if (type !== 0 && type !== 1) continue;
        out.push({ key: ent.key.subarray(0, ent.key.length - 8), value: ent.value, seq, type });
      }
    }
    return out;
  };

  /* ---------- WAL / MANIFEST 物理记录 ---------- */
  L.readLogRecords = function (buf, opts) {
    opts = opts || {}; const strict = opts.strict === true;   // 默认宽容
    const records = [], errors = []; let p = 0, partial = [];
    records.crcStyle = 'unknown';
    while (p + HEADER <= buf.length) {
      const blockOff = p % BLOCK;
      if (BLOCK - blockOff < HEADER) { p += BLOCK - blockOff; continue; }
      const want = U.getU32(buf, p), len = U.getU16(buf, p + 4), type = buf[p + 6];
      if (type === 0 && len === 0) { p += HEADER; continue; } // 预分配/填充区，保留已有分片
      if (p + HEADER + len > buf.length) { errors.push(`日志尾部截断 @${p}`); break; }
      const data = buf.subarray(p + HEADER, p + HEADER + len);
      {
        const body = U.concat([new Uint8Array([type]), data]);
        const calc = U.crc32c(body), c32 = U.crc32(body);
        if (records.crcStyle === 'unknown') {
          if (want === U.maskCrc(calc)) records.crcStyle = 'masked-crc32c';
          else if (want === calc || U.unmaskCrc(want) === calc) records.crcStyle = 'plain-crc32c';
          else if (want === c32) records.crcStyle = 'plain-crc32';
          else if (want === U.maskCrc(c32)) records.crcStyle = 'masked-crc32';
        }
        const okCrc = want === U.maskCrc(calc) || want === calc ||
                      U.unmaskCrc(want) === calc || want === U.maskCrc(c32) || want === c32;
        if (!okCrc) {
          if (strict) { errors.push(`CRC 不匹配 @${p}`); p += HEADER + len; partial = []; continue; }
          if (errors.length < 50) errors.push(`CRC 不匹配 @${p}（已宽容读取）`);
        }
      }
      p += HEADER + len;
      if (type === 1) { records.push(U.concat([data])); partial = []; }
      else if (type === 2) { partial = [data]; }
      else if (type === 3) { if (partial.length) partial.push(data); }
      else if (type === 4) { if (partial.length) { partial.push(data); records.push(U.concat(partial)); } partial = []; }
      else { partial = []; errors.push(`未知记录类型 ${type} @${p}`); }
      const now = p % BLOCK;
      if (now && BLOCK - now < HEADER) p += BLOCK - now;
    }
    records.errors = errors;
    return records;
  };
  /* WriteBatch: seq(uint64 LE) + count(uint32 LE) + [type + varstr(key) + varstr(value)] */
  L.parseWriteBatch = function (b) {
    if (b.length < 12) throw new Error('WriteBatch 过短');
    const seq = U.getU64(b, 0), count = U.getU32(b, 8);
    let p = 12; const ops = [];
    for (let i = 0; i < count; i++) {
      if (p >= b.length) throw new Error('WriteBatch 截断');
      const t = b[p++]; let n;
      [n, p] = U.readVar(b, p); if (p + n > b.length) throw new Error('WriteBatch key 截断');
      const key = b.slice(p, p + n); p += n;
      let value = null;
      if (t === 1) { [n, p] = U.readVar(b, p); if (p + n > b.length) throw new Error('WriteBatch value 截断'); value = b.slice(p, p + n); p += n; }
      else if (t !== 0) throw new Error('未知 WriteBatch 操作 ' + t);
      ops.push({ type: t, key, value });
    }
    return { seq, ops };
  };
  /* VersionEdit：完整字段（含 compact pointer / 新增文件 / 删除文件） */
  L.parseManifest = function (buf) {
    const res = { logNumber: 0, nextFileNumber: 0, lastSequence: 0, prevLogNumber: 0, files: new Set(), levels: new Map(), errors: [] };
    const records = L.readLogRecords(buf);
    for (const e of records.errors) res.errors.push(e);
    for (const rec of records) {
      let p = 0;
      while (p < rec.length) {
        const tag = rec[p++]; let v;
        try {
          switch (tag) {
            case 1: [v, p] = U.readVar(rec, p); p += v; break;                       // comparator
            case 2: [v, p] = U.readVar(rec, p); res.logNumber = v; break;
            case 3: [v, p] = U.readVar(rec, p); res.nextFileNumber = v; break;
            case 4: [v, p] = U.readVar(rec, p); res.lastSequence = v; break;
            case 5: [v, p] = U.readVar(rec, p); [v, p] = U.readVar(rec, p); p += v; break; // compact pointer
            case 6: [v, p] = U.readVar(rec, p); [v, p] = U.readVar(rec, p); res.files.delete(v); break;
            case 7: {
              [v, p] = U.readVar(rec, p); const level = v;
              let f; [f, p] = U.readVar(rec, p); res.files.add(f); res.levels.set(f, level);
              [v, p] = U.readVar(rec, p);                                            // file size
              [v, p] = U.readVar(rec, p); p += v;                                    // smallest key
              [v, p] = U.readVar(rec, p); p += v;                                    // largest key
              break;
            }
            case 9: [v, p] = U.readVar(rec, p); res.prevLogNumber = v; break;
            default: throw new Error('未知 VersionEdit 字段 ' + tag);
          }
        } catch (e) { res.errors.push(e.message); p = rec.length; }
      }
    }
    return res;
  };

  const numOf = s => { const m = /(\d{5,})(?=\.|$)/.exec(s); return m ? +m[1] : -1; };
  /* 还原为 kv 视图。
     MANIFEST 只作为「排序参考」而非硬过滤：真实存档里 MANIFEST 可能被截断、
     VersionEdit 有未知字段、或客户端尚未 compaction 而数据仍在 .log 中；
     一旦按 files 集合/logNumber 硬过滤，就会整批丢表丢日志，出现「解析不出键值」。
     这里读全部表与全部日志，靠 internal key / WriteBatch 的序列号决胜。 */
  L.open = function (files, opts) {
    opts = opts || {};
    L.crcWarnings = [];
    const byName = new Map(files.map(f => [f.name, f.data]));
    const kv = new Map(), seqMap = new Map();
    let maxSeq = 0, maxNum = 0;
    for (const f of files) maxNum = Math.max(maxNum, numOf(f.name));
    let manifest = { logNumber: 0, nextFileNumber: 0, lastSequence: 0, prevLogNumber: 0, files: new Set(), levels: new Map(), errors: [] };
    try {
      const curName = U.fromUtf8(byName.get('CURRENT') || new Uint8Array()).trim();
      const mf = byName.get(curName);
      if (mf) manifest = L.parseManifest(mf);
    } catch (e) { manifest.errors.push(e.message); }
    const levelOf = f => manifest.levels.get(numOf(f.name)) ?? 99;
    const tables = files.filter(f => /\.(ldb|sst)$/i.test(f.name)).sort((a, b) => levelOf(a) - levelOf(b) || numOf(a.name) - numOf(b.name));
    const logs = files.filter(f => /\.log$/i.test(f.name)).sort((a, b) => numOf(a.name) - numOf(b.name));
    const tableErrors = [], logErrors = [];
    function apply(k, value, seq, type) {
      const old = seqMap.get(k);
      if (old !== undefined && seq < old) return false;
      seqMap.set(k, seq);
      if (type === 0) kv.delete(k); else kv.set(k, value);
      maxSeq = Math.max(maxSeq, seq);
      return true;
    }
    let tableEntries = 0;
    for (const t of tables) {
      try {
        for (const e of L.readTable(t.data, opts)) { tableEntries++; apply(U.hex(e.key), e.value, e.seq, e.type); }
      } catch (err) { tableErrors.push(t.name + ': ' + err.message); }
    }
    /* 主重放集：>= MANIFEST.logNumber（与 LevelDB Recover 一致）。
       若 MANIFEST 缺失/损坏/记录的日志号异常导致主集为空且整体无键值，
       再兜底重放全部旧日志 —— 客户端存档常把数据留在未 compaction 的 .log 里。 */
    const activeLogs = manifest.logNumber > 0 ? logs.filter(g => numOf(g.name) >= manifest.logNumber) : logs.slice();
    const fallbackLogs = logs.filter(g => !activeLogs.includes(g));
    let crcStyle = 'masked-crc32c';  // 标准 LevelDB 默认
    function replay(list) {
      for (const g of list) {
        const recs = L.readLogRecords(g.data, opts);
        if (crcStyle === 'masked-crc32c' && recs.crcStyle !== 'unknown') crcStyle = recs.crcStyle;
        for (const e of recs.errors) logErrors.push(g.name + ': ' + e);
        for (const rec of recs) {
          let batch; try { batch = L.parseWriteBatch(rec); } catch (e) { logErrors.push(g.name + ': ' + e.message); continue; }
          maxSeq = Math.max(maxSeq, batch.seq + batch.ops.length);
          batch.ops.forEach((op, i) => apply(U.hex(op.key), op.value, batch.seq + i, op.type));
        }
      }
    }
    replay(activeLogs);
    let usedFallback = false;
    if (kv.size === 0 && fallbackLogs.length) { replay(fallbackLogs); usedFallback = true; }
    maxNum = Math.max(maxNum, manifest.nextFileNumber, manifest.logNumber);
    maxSeq = Math.max(maxSeq, manifest.lastSequence);
    return { kv, seqMap, manifest, maxNum, maxSeq, tables: tables.length, logs: logs.length,
             tableEntries, tableErrors, logErrors, manifestErrors: manifest.errors,
             crcWarnings: L.crcWarnings.slice(), usedFallback, activeLogs: activeLogs.length, crcStyle };
  };

  /* ---------- WAL 写出（含「块尾恰好剩 7 字节」原版特例） ---------- */
  L.crcOf = function (body, style) {
    if (style === 'plain-crc32c') return U.crc32c(body);
    if (style === 'plain-crc32') return U.crc32(body);
    if (style === 'masked-crc32') return U.maskCrc(U.crc32(body));
    return U.maskCrc(U.crc32c(body));
  };
  L.buildWal = function (puts, seq, opts) {
    const style = (opts && opts.crcStyle) || 'masked-crc32c';
    const parts = [U.u64(seq), U.u32(puts.length)];
    for (const p of puts) parts.push(new Uint8Array([1]), U.writeVar(p.key.length), p.key, U.writeVar(p.value.length), p.value);
    const payload = U.concat(parts);
    const out = []; let p = 0, blockOff = 0, begin = true;
    function emit(type, frag) {
      const crc = L.crcOf(U.concat([new Uint8Array([type]), frag]), style);
      out.push(U.concat([U.u32(crc), U.u16(frag.length), new Uint8Array([type]), frag]));
      blockOff += HEADER + frag.length;
      if (blockOff >= BLOCK) blockOff = 0;
    }
    while (p < payload.length) {
      const leftover = BLOCK - blockOff;
      if (leftover < HEADER) {
        if (leftover > 0) { out.push(new Uint8Array(leftover)); blockOff = 0; }
        else blockOff = 0;
      }
      const avail = BLOCK - blockOff - HEADER;
      const left = payload.length - p;
      if (avail === 0) { emit(begin ? 2 : 3, new Uint8Array(0)); begin = false; continue; } // 零长度 FIRST/MIDDLE 填满 7 字节
      const n = Math.min(avail, left), end = n === left;
      const type = begin && end ? 1 : begin ? 2 : end ? 4 : 3;
      emit(type, payload.subarray(p, p + n));
      p += n; begin = end;
    }
    return { data: U.concat(out), seq, records: puts.length };
  };
  L.nextLogName = maxNum => String(maxNum + 1).padStart(6, '0') + '.log';

  /* ---------- 原版风格 sstable 构建器（前缀压缩 / restart / CRC trailer / metaindex / footer） ---------- */
  function cmp(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  }
  function encodeBlock(entries, interval) {
    const parts = [], restarts = []; let p = 0, last = new Uint8Array(0);
    entries.forEach((e, i) => {
      const restart = i % interval === 0;
      let shared = 0;
      if (!restart) { while (shared < last.length && shared < e.key.length && last[shared] === e.key[shared]) shared++; }
      if (restart) restarts.push(p);
      const delta = e.key.subarray(shared);
      const a = U.concat([U.writeVar(shared), U.writeVar(delta.length), U.writeVar(e.value.length), delta, e.value]);
      parts.push(a); p += a.length; last = e.key;
    });
    for (const r of restarts) parts.push(U.u32(r));
    parts.push(U.u32(restarts.length));
    return U.concat(parts);
  }
  L.encodeBlock = encodeBlock;
  /* entries: [{key: 用户键, value, seq?, type?}]；返回完整 .ldb 文件字节 */
  L.buildTable = function (entries, opts) {
    opts = opts || {};
    const compression = opts.compression === undefined ? 4 : opts.compression;
    const sorted = entries.map(e => ({
      key: U.concat([e.key, U.u64((BigInt(e.seq === undefined ? 1 : e.seq) << 8n) | BigInt(e.type === undefined ? 1 : e.type))]),
      value: e.value
    })).sort((a, b) => cmp(a.key, b.key));
    const data = encodeBlock(sorted, RESTART_INTERVAL);
    const dataC = U.compressBlock(data, compression);
    const trailer = c => U.concat([c, new Uint8Array([compression]), U.u32(U.maskCrc(U.crc32c(U.concat([new Uint8Array([compression]), c]))))]);
    const dataTr = trailer(dataC);
    const lastKey = sorted.length ? sorted[sorted.length - 1].key : new Uint8Array(0);
    const meta = encodeBlock([], RESTART_INTERVAL), metaC = U.compressBlock(meta, compression), metaTr = trailer(metaC);
    const metaOff = dataTr.length;
    const index = encodeBlock([{ key: lastKey, value: handleBytes(0, dataC.length) }], RESTART_INTERVAL);
    const indexC = U.compressBlock(index, compression), indexTr = trailer(indexC);
    const indexOff = metaOff + metaTr.length;
    const footer = new Uint8Array(FOOTER);
    const mh = handleBytes(metaOff, metaC.length), ih = handleBytes(indexOff, indexC.length);
    footer.set(mh, 0); footer.set(ih, mh.length);
    new DataView(footer.buffer).setBigUint64(40, MAGIC, true);
    return U.concat([dataTr, metaTr, indexTr, footer]);
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
