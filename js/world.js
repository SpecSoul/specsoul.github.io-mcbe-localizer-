/* MCBE 存档汉化器 · 世界数据层 (v2)
   键空间解析（含 21 字节 Jigsaw 键、维度、子区块、文本键族）、
   值解码（NBT 串联根 / zlib 包裹 / 格式嗅探）、
   语义化文本提取（告示牌正反面、JSON 文本组件、书页、物品、NPC、计分板…）、
   无损回写 + 逐路径 roundtrip 校验 + 重放模拟。 */
(function (root) {
  'use strict';
  const M = root.MCBE = root.MCBE || {};
  const U = M.util, N = M.nbt, L = M.leveldb;
  const W = M.world = {};
  const T = N.T;
  W.VERSION = '2.0';

  const TAG_NAMES = {
    0x2b:'Data3D',0x2c:'Version',0x2d:'Data2D',0x2e:'Data2DLegacy',0x2f:'SubChunkPrefix',
    0x30:'LegacyTerrain',0x31:'BlockEntity',0x32:'Entity',0x33:'PendingTicks',0x34:'BlockExtraData',
    0x35:'BiomeState',0x36:'FinalizedState',0x37:'ConversionData',0x38:'BorderBlocks',
    0x39:'HardcodedSpawners',0x3a:'RandomTicks',0x3b:'Checksums',0x3c:'GenerationSeed',
    0x3d:'MetaDataHash',0x3e:'BlendingBiomeHeight',0x3f:'BlendingData',0x40:'ActorDigestVersion',
    0x41:'AABBVolumes',0x76:'LegacyVersion',0x77:'JigsawStructureBlueprint'
  };
  const NBT_TAGS = new Set([0x31, 0x32, 0x33, 0x3a, 0x77]);
  const TEXT_KEY_PREFIXES = [
    'actorprefix','digp','player_','~local_player','scoreboard','structuretemplate','tickingarea',
    'portals','AutonomousEntities','mobevents','DynamicProperties','VILLAGE_','schedulerWT',
    'map_','Overworld','Nether','TheEnd','BiomeData','RealmsStoriesData_','SST_','legacy_console_player_'
  ];
  const DIGEST_PREFIXES = ['digp'];

  const norm = k => String(k).toLowerCase().replace(/[_\-\s]/g, '');
  W.norm = norm;

  W.keyInfo = function (key) {
    const n = key.length;
    let printable = true;
    for (let i = 0; i < n; i++) if (key[i] < 32 || key[i] > 126) { printable = false; break; }
    /* 区块键：x(i32) z(i32) [dim(i32)] tag(u8) [subchunkY(i8)] [structureId(8)] */
    if ((n === 9 || n === 10 || n === 13 || n === 14 || n === 21) && !printable) {
      const x = U.getI32(key, 0), z = U.getI32(key, 4), hasDim = n >= 13;
      const dim = hasDim ? U.getI32(key, 8) : 0;
      const tag = key[hasDim ? 12 : 8];
      const dimName = dim === 1 ? '下界' : dim === 2 ? '末地' : dim === 0 ? '主世界' : '维度' + dim;
      const tn = TAG_NAMES[tag] || ('Tag' + tag);
      const subY = tag === 0x2f ? key[hasDim ? 13 : 9] : null;
      const jigsaw = tag === 0x78 || n === 21;
      const desc = `${dimName} 区块(${x},${z}) · ${tn}${subY !== null ? ' Y' + (subY > 127 ? subY - 256 : subY) : ''}${jigsaw ? ' · 结构蓝图' : ''}`;
      return { desc, dim, x, z, tag, tagName: tn, subY, nbt: NBT_TAGS.has(tag), chunk: true, category: 'chunk' };
    }
    const ascii = U.fromUtf8(key).replace(/[^\x20-\x7e]/g, '·');
    let label = ascii, category = 'other';
    if (ascii.startsWith('actorprefix')) { label = '实体 actorprefix#' + U.hex(key.subarray(11, 19)); category = 'actor'; }
    else if (DIGEST_PREFIXES.some(p => ascii.startsWith(p))) { label = '实体摘要 digp'; category = 'digest'; }
    else if (ascii.startsWith('player_') || ascii === '~local_player') { label = ascii.startsWith('player_') ? '玩家数据 ' + ascii.slice(7) : '本地玩家 ~local_player'; category = 'player'; }
    else if (ascii.startsWith('map_')) { label = '地图 ' + ascii.slice(4); category = 'map'; }
    else if (ascii.startsWith('VILLAGE_')) { label = '村庄数据'; category = 'village'; }
    else if (TEXT_KEY_PREFIXES.some(p => ascii.startsWith(p))) { label = ascii; category = 'data'; }
    return { desc: label, nbt: category !== 'digest' && !ascii.startsWith('game_') && !ascii.startsWith('BIOME'),
             chunk: false, text: ascii, category };
  };

  /* 值解码：兼容串联根标签、单根、zlib 包裹、尾部填充 */
  W.decodeValue = function (value) {
    let buf = value, wrap = 'none';
    /* 少数存档的部分 LevelDB 值是 zlib 包裹的 NBT；解压失败不放弃原值 */
    if (buf.length > 6 && (buf[0] & 0x0f) === 8 && (((buf[0] << 8) | buf[1]) % 31 === 0)) {
      try { buf = U.inflateZlib(buf); wrap = 'zlib'; }
      catch (e) { return { roots: [], wrap: 'none', error: 'zlib 值解压失败: ' + e.message }; }
    }
    if (buf[0] !== T.COMPOUND) return { roots: [], wrap, error: '非 NBT 复合根' };
    const r = N.readRoots(buf);
    /* 串联根标签序列后可能带少量填充/对齐字节；只要解出了完整根就采用，
       不再因为尾部字节多而整条记录作废 */
    if (r.roots.length) return { roots: r.roots.map(x => x.tag), wrap, trailing: r.trailing, partial: r.trailing > 16 };
    return { roots: [], wrap, error: 'NBT 首个根标签解析失败' };
  };

  const TEXT_KEYS = new Set(normList([
    'text','text1','text2','text3','text4','customname','nametag','name','lore','display','pages',
    'title','author','filtered_title','command','interactive_text','dialogue','description','message',
    'body','hovertext','tip','subtitle','actionbar','rawtext','book','custom_name','itemname',
    'displayname','display_name','label','note','content','phrase','signtext','textstring','string',
    'narration','objective','displayname','scoreboardname','hoverevent','clickvalue','structurename',
    'messages','fronttext','backtext','filteredtitle','textcomponent','rawtext','hovertext',
    'itemname','customname','nametag','booktitle','pagecontent','signtext','textstring',
    'interactivetext','dialogue','description','tip','subtitle','actionbar','title','author'
  ]));
  /* 这些键之下的字符串，即使键名未在白名单内，也按「结构感知」兜底提取 */
  const TEXT_CONTAINERS = new Set(normList([
    'fronttext','backtext','front_text','back_text','messages','pages','lore','items','display',
    'book','signtext','textcomponent','dialogue','interactive_text','hovertext','rawtext'
  ]));
  function normList(a) { return a.map(norm); }
  const SKIP_KEYS = new Set(normList([
    'textowner','id','identifier','type','xuid','uuid','color','signtextcolor','persistformatting',
    'version','storageversion','basegameversion','worldversion','generator','flatworldlayers',
    'biome','block','states','statestring','facing','metadata','definition','definitions','filter',
    'event','events','components','componentgroups','format_version','name_hash','hash','key','keys',
    'x','y','z','pos','uniqueid','actoruniqueid','unique_id','levelname','worldname','packid','path',
    'textowner','skinid','capeid','itemid','blockname','structureid','savename','namespacedid'
  ]));
  W.TEXT_KEYS = TEXT_KEYS;

  function isTranslatable(s) {
    if (typeof s !== 'string' || s.length < 1 || s.length > 16000) return false;
    if (!/[\p{L}]/u.test(s)) return false;
    const t = s.trim(); if (!t) return false;
    if (/^[0-9a-fA-F]{8}-[0-9a-fA-F-]{20,}$/.test(t)) return false;
    if (/^(true|false|null|undefined|\d+(\.\d+)?|0x[0-9a-f]+)$/i.test(t)) return false;
    if (/^[A-Za-z0-9_.:\/+\-]+$/.test(t)) {
      if (/[:_.\/]/.test(t)) return false;                       // 命名空间 / 标识符 / 翻译键
      if (/^[A-Fa-f0-9]{16,}$/.test(t)) return false;           // 十六进制 ID
    }
    if (/^(@|#|\/)[a-z]/i.test(t)) return false;
    if (/^minecraft:/i.test(t)) return false;
    if (/^[§&\u00a7][0-9a-fk-or]$/i.test(t)) return false;
    if (/^(air|stone|dirt|water|lava|black|white|red|green|blue|gray|grey|cyan|purple|brown|orange|lime|pink|yellow|magenta|lightblue|lightgray)$/i.test(t)) return false;
    return true;
  }
  W.isTranslatable = isTranslatable;

  W.pathString = N.pathString;
  /* JSON 文本组件：只取自然语言叶子，翻译键 translate 与 selector 不翻 */
  function jsonLeaves(obj, base, out) {
    if (typeof obj === 'string') {
      const pk = norm((base[base.length - 1] || {}).k || '');
      if (/^(text|value|with|extra|hovertext|title|subtitle|message)$/.test(pk)) out.push(base);
      return;
    }
    if (Array.isArray(obj)) {
      const pk = norm((base[base.length - 1] || {}).k || '');
      obj.forEach((v, i) => {
        if (typeof v === 'string' && /^(text|with|extra|hovertext|value)$/.test(pk)) out.push(base.concat([{ i }]));
        else jsonLeaves(v, base.concat([{ i }]), out);
      });
      return;
    }
    if (obj && typeof obj === 'object') {
      for (const k of Object.keys(obj)) {
        const v = obj[k], nk = norm(k);
        if (typeof v === 'string' && /^(text|message|title|subtitle|hovertext|value)$/.test(nk)) out.push(base.concat([{ k }]));
        else if (nk !== 'translate' && nk !== 'selector' && nk !== 'score' && nk !== 'keybind') jsonLeaves(v, base.concat([{ k }]), out);
      }
    }
  }
  function getJsonLeaf(obj, path) { let v = obj; for (const t of path) v = t.i !== undefined ? v[t.i] : v[t.k]; return v; }

  function classify(path, info, rootTag) {
    const ks = path.filter(t => t.k).map(t => norm(t.k));
    const v = rootTag && rootTag.t === T.COMPOUND ? rootTag.v : {};
    const id = String((v.id && v.id.t === T.STRING ? v.id.v : v.identifier && v.identifier.t === T.STRING ? v.identifier.v : '') || '').toLowerCase();
    if (ks.some(k => /^(fronttext|backtext|text1|text2|text3|text4|messages|signtext)$/.test(k)) || /sign/.test(id)) return '告示牌';
    if (ks.some(k => /^(pages|book|filteredtitle|author)$/.test(k))) return '书与笔';
    if (ks.some(k => /^command/.test(k)) || /command/.test(id)) return '命令方块';
    if (ks.some(k => /^(interactivetext|dialogue|description|message|body|tip|hovertext|narration)$/.test(k))) return '对话/描述';
    if (ks.some(k => /^(customname|nametag|name|lore|display|itemname|displayname|customname|label)$/.test(k))) return '名称/物品';
    if (info.category === 'player') return '玩家数据';
    if (info.category === 'actor') return '实体/NPC';
    if (info.category === 'village') return '村庄数据';
    if (info.category === 'map') return '地图';
    if (info.category === 'data') return '世界数据';
    return '其他文本';
  }
  function sideHint(path) {
    const bits = [];
    for (let i = 0; i < path.length; i++) {
      const k = path[i].k; if (!k) continue;
      const l = norm(k);
      if (l === 'fronttext') bits.push('正面');
      if (l === 'backtext') bits.push('背面');
      if (/^text([1-4])$/.test(l)) bits.push('第' + (+l.slice(-1)) + '行');
      if (l === 'messages' && path[i + 1] && path[i + 1].i !== undefined) bits.push('第' + (path[i + 1].i + 1) + '行');
      if (l === 'items' && path[i + 1] && path[i + 1].i !== undefined) bits.push('槽位' + (path[i + 1].i + 1));
      if (l === 'pages' && path[i + 1] && path[i + 1].i !== undefined) bits.push('第' + (path[i + 1].i + 1) + '页');
      if (l === 'lore' && path[i + 1] && path[i + 1].i !== undefined) bits.push('Lore' + (path[i + 1].i + 1));
    }
    return bits.join(' · ');
  }
  function rootLabel(rootTag) {
    if (rootTag.t !== T.COMPOUND) return '';
    const v = rootTag.v;
    const id = v.id && v.id.t === T.STRING ? v.id.v : (v.identifier && v.identifier.t === T.STRING ? v.identifier.v : '');
    const xyz = ['x','y','z'].map(k => v[k] && (v[k].t === T.INT || v[k].t === T.SHORT) ? v[k].v : null);
    const pos = xyz.every(x => x !== null) ? ` @${xyz.join(',')}` : '';
    return (id || 'NBT') + pos;
  }

  W.extract = function (db, opts) {
    opts = opts || {};
    const entries = [], decoded = new Map(), errors = [];
    let scanned = 0, nbtRecords = 0, stringTags = 0, jsonStrings = 0, rejected = 0;
    for (const [keyHex, value] of db.kv) {
      scanned++;
      const key = U.unhex(keyHex), info = W.keyInfo(key);
      if (!info.nbt || !value || !value.length) continue;
      const d = W.decodeValue(value);
      if (!d.roots.length) { if (d.error && errors.length < 50) errors.push(info.desc + ': ' + d.error); continue; }
      decoded.set(keyHex, d); nbtRecords++;
      d.roots.forEach((rootTag, ri) => {
        const baseCtx = `${info.desc} · ${rootLabel(rootTag)}`;
        function add(source, path, info, rootTag, ri, keyHex) {
          const ps = N.pathString(path);
          const kind = classify(path, info, rootTag), side = sideHint(path);
          entries.push({
            id: U.hash(keyHex + '|' + ri + '|' + ps),
            key: keyHex, root: ri, path: ps, source, target: '', kind,
            context: `${baseCtx} · ${kind}${side ? ' · ' + side : ''}`
          });
        }
        N.walk(rootTag, (tag, path) => {
          if (tag.t !== T.STRING) return;
          stringTags++;
          const s = tag.v;
          let kn = '', inContainer = false;
          for (let j = path.length - 1; j >= 0; j--) {
            if (path[j].k === undefined) continue;
            const nk = norm(path[j].k);
            if (!kn) kn = nk;
            if (TEXT_CONTAINERS.has(nk)) { inContainer = true; break; }
          }
          /* 原始 JSON 文本组件：抽出 text/with/extra 叶子，其余字段原样保留 */
          if (s && (s[0] === '{' || s[0] === '[') && s.length > 2 && s.length < 200000) {
            let obj = null; try { obj = JSON.parse(s); } catch (e) {}
            if (obj && typeof obj === 'object') {
              const leaves = []; jsonLeaves(obj, [], leaves);
              if (leaves.length) {
                jsonStrings++;
                for (const lp of leaves) {
                  const leaf = getJsonLeaf(obj, lp);
                  if (typeof leaf === 'string' && isTranslatable(leaf)) add(leaf, path.concat([{ k: '#json' }], lp), info, rootTag, ri, keyHex);
                }
                return;
              }
            }
          }
          if (SKIP_KEYS.has(kn)) { rejected++; return; }
          /* 三层判定：白名单键 / 位于已知文本容器内 / 用户开启全量扫描 */
          const structural = inContainer || (info.category === 'actor' && /^(customname|nametag|interactivetext|name)$/.test(kn));
          if (!TEXT_KEYS.has(kn) && !structural && !opts.aggressive) { rejected++; return; }
          if (isTranslatable(s)) add(s, path, info, rootTag, ri, keyHex);
          else rejected++;
        });
      });
    }
    return { entries, decoded, scanned, nbtRecords, errors, stringTags, jsonStrings, rejected };
  };

  /* 译文写回：生成可被游戏重放的 WAL；支持 zlib 包装值；逐路径 roundtrip 自检 */
  W.patch = function (db, ex, byId, bySource) {
    const modified = new Map(), failures = [];
    let applied = 0, skipped = 0, unchanged = 0;
    for (const e of ex.entries) {
      let t = byId && byId.get(e.id);
      if (t === undefined || t === null) t = bySource && bySource.get(e.source);
      if (t === undefined || t === null || t === '') { skipped++; continue; }
      if (t === e.source) { unchanged++; continue; }
      let d = modified.get(e.key);
      if (!d) {
        const orig = ex.decoded.get(e.key);
        if (!orig) { skipped++; failures.push('缺少解码缓存 ' + e.key); continue; }
        /* 深拷贝：避免改动 ex.decoded 缓存，导致二次生成补丁或校验时用到已被翻译的 NBT */
        d = { roots: N.readRoots(N.writeRoots(orig.roots)).roots.map(r => r.tag), wrap: orig.wrap };
        modified.set(e.key, d);
      }
      try { N.resolve(d.roots[e.root], e.path).set(String(t)); applied++; }
      catch (err) { skipped++; failures.push(e.id + ': ' + err.message); }
    }
    const puts = [], roundtrip = { checked: 0, failed: 0 };
    for (const [keyHex, d] of modified) {
      let body;
      try { body = N.writeRoots(d.roots); } catch (err) { failures.push('序列化失败 ' + keyHex + ': ' + err.message); continue; }
      const value = d.wrap === 'zlib' ? U.deflateZlib(body) : body;
      puts.push({ key: U.unhex(keyHex), value });
      const check = W.decodeValue(value);
      if (check.roots.length !== d.roots.length) { roundtrip.failed++; failures.push('roundtrip 根数不符 ' + keyHex); }
      for (const e of ex.entries) {
        if (e.key !== keyHex) continue;
        const want = byId && byId.get(e.id) !== undefined ? byId.get(e.id) : (bySource && bySource.get(e.source));
        if (want === undefined || want === e.source) continue;
        roundtrip.checked++;
        try { if (N.resolve(check.roots[e.root], e.path).get() !== String(want)) { roundtrip.failed++; failures.push('roundtrip 值不符 ' + e.id); } }
        catch (err) { roundtrip.failed++; failures.push('roundtrip 路径失效 ' + e.id); }
      }
    }
    const seq = db.maxSeq + puts.length + 1000;
    const wal = L.buildWal(puts, seq, { crcStyle: db.crcStyle || 'masked-crc32c' });
    return { ...wal, puts, applied, skipped, unchanged, roundtrip, failures, logName: L.nextLogName(db.maxNum) };
  };

  /* 模拟「原 db + 补丁 .log」被游戏打开后的结果，逐条核对期望值 */
  W.verify = function (dbFiles, wal, expected, opts) {
    const db2 = L.open(dbFiles.concat([{ name: wal.logName, data: wal.data }]), opts);
    const ex2 = W.extract(db2, opts);
    let hit = 0; const mismatches = [];
    for (const e of ex2.entries) {
      const t = expected.get(e.id);
      if (t !== undefined && e.source === t) hit++;
      else if (t !== undefined && mismatches.length < 20) mismatches.push(e.id + ': ' + e.source + ' ≠ ' + t);
    }
    return { hit, total: expected.size, mismatches, db: db2, entries: ex2.entries.length };
  };

  W.stats = function (ex, db, fileMap) {
    const kinds = {}, dims = {}, categories = {};
    for (const e of ex.entries) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
    for (const k of db.kv.keys()) {
      const kk = U.unhex(k), info = W.keyInfo(kk);
      if (info.chunk) { const d = info.dim === 1 ? '下界' : info.dim === 2 ? '末地' : '主世界'; dims[d] = (dims[d] || 0) + 1; }
      categories[info.category] = (categories[info.category] || 0) + 1;
    }
    let levelVersion = null;
    try { for (const f of fileMap) if (f.name === 'level.dat') { levelVersion = N.readLevelDat(f.data).version; break; } } catch (e) {}
    return { kinds, dims, categories, levelVersion, records: db.kv.size, nbtRecords: ex.nbtRecords,
             texts: ex.entries.length, tables: db.tables, logs: db.logs,
             tableEntries: db.tableEntries, tableErrors: db.tableErrors, logErrors: db.logErrors,
             manifestErrors: db.manifestErrors, crcWarnings: db.crcWarnings || [], decodeErrors: ex.errors,
             stringTags: ex.stringTags, jsonStrings: ex.jsonStrings, rejected: ex.rejected };
  };

  /* 原始记录检查器：当「解析好了但没东西」时，用来看清 db 里到底存了什么 */
  W.inspect = function (db, limit) {
    limit = limit || 40;
    const rows = [];
    for (const [keyHex, value] of db.kv) {
      if (rows.length >= limit) break;
      const key = U.unhex(keyHex), info = W.keyInfo(key);
      const d = info.nbt && value && value.length ? W.decodeValue(value) : { roots: [], error: '未按 NBT 解析' };
      rows.push({
        keyHex, desc: info.desc, category: info.category, nbt: !!info.nbt,
        valueLen: value ? value.length : 0,
        head: value ? U.hex(value.subarray(0, 12)) : '',
        roots: d.roots ? d.roots.length : 0,
        error: d.error || ''
      });
    }
    return rows;
  };

})(typeof globalThis !== 'undefined' ? globalThis : this);
