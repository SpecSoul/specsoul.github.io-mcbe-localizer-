/* MCBE Localizer v2 · 端到端自测：node tests/selftest.js
   合成原版风格 sstable / MANIFEST / WAL / 1.19+1.20 混合文本，验证
   NBT(三格式) → 压缩 → LevelDB → 提取 → 翻译包 → 回写 → 重放校验 → ZIP → 界面静态检查。 */
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const base = path.join(__dirname, '..', 'js');
for (const f of ['util', 'nbt', 'leveldb', 'world', 'formats']) require(path.join(base, f + '.js'));
const { util: U, nbt: N, leveldb: L, world: W, formats: F } = globalThis.MCBE;
const T = N.T;
const tag = (t, v) => ({ t, v });
const S = v => tag(T.STRING, v), I = v => tag(T.INT, v), B = v => tag(T.BYTE, v);
const C = o => tag(T.COMPOUND, o), Li = (et, items) => tag(T.LIST, { et, items });
const Buf = b => Buffer.from(b);
let pass = 0;
const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); pass++; };
const t0 = Date.now();
async function MAIN() {

console.log('── 1. NBT 三格式与路径寻址');
const levelDatTag = C({ LevelName: S('Test World'), RandomSeed: I(42), experiments: C({ a: B(1) }),
  list: Li(T.STRING, ['a', 'b']), bytes: tag(T.BYTE_ARRAY, new Uint8Array([1, 2, 3])),
  ints: tag(T.INT_ARRAY, new Int32Array([7, 8])), longs: tag(T.LONG_ARRAY, [9n, 10n]),
  fl: tag(T.FLOAT, 1.5), db: tag(T.DOUBLE, 2.25), sh: tag(T.SHORT, -3), lo: tag(T.LONG, 123456789n) });
const levelDat = Buffer.concat([Buf(U.u32(10)), Buf(U.u32(N.writeTag(levelDatTag).length)), Buf(N.writeTag(levelDatTag))]);
ok(N.readLevelDat(levelDat).tag.v.LevelName.v === 'Test World', 'level.dat 头与内容');
ok(N.readLevelDat(levelDat).size === N.writeTag(levelDatTag).length, 'level.dat 长度字段');
const be = N.writeRoots([levelDatTag, levelDatTag]);
ok(N.readRoots(be).roots.length === 2, '串联根标签');
ok(N.readRoots(Buffer.concat([Buf(be), Buffer.alloc(4)])).roots.length === 2, '尾部零填充容忍');
{
  const w = new N.Writer({ endian: 'big', network: false, strLen: 'i16', rootName: true }); w.root(levelDatTag);
  const big = w.bytes(), r = new N.Reader(big, 0, { endian: 'big' }).root();
  ok(r.tag.v.LevelName.v === 'Test World' && r.name === '', 'Java 大端 NBT 往返');
  const nw = new N.Writer({ network: true, strLen: 'varint', rootName: false }); nw.root(levelDatTag);
  const net = nw.bytes(), nr = new N.Reader(net, 0, { network: true, strLen: 'varint', rootName: false }).root();
  ok(nr.tag.v.RandomSeed.v === 42 && nr.name === '', '基岩版网络 NBT 往返');
  ok(N.sniff(Buf(N.writeTag(levelDatTag))).kind === 'bedrock', 'sniff 小端存储');
  ok(N.sniff(big).kind === 'java', 'sniff 大端存储');
  ok(N.sniff(net).kind === 'network', 'sniff 网络格式');
  ok(N.sniff(U.deflateZlib(N.writeTag(levelDatTag))).kind === 'zlib', 'sniff zlib 包裹');
  ok(N.sniff(Buffer.from('hello')).kind === 'unknown', 'sniff 非 NBT');
  const rt = C({ Items: Li(T.COMPOUND, [{ display: C({ Name: S('Sword') }) }]) });
  const p = 'Items[0].display.Name';
  ok(N.resolve(rt, p).get() === 'Sword', '路径读取');
  N.resolve(rt, p).set('译:宝剑');
  ok(rt.v.Items.v.items[0].display.v.Name.v === '译:宝剑', '列表内路径写回');
  const jt = C({ front_text: C({ messages: Li(T.STRING, ['{"text":"Hi","color":"red"}']) }) });
  ok(N.resolve(jt, 'front_text.messages[0].#json.text').get() === 'Hi', 'JSON 文本叶子读取');
  N.resolve(jt, 'front_text.messages[0].#json.text').set('你好');
  ok(JSON.parse(jt.v.front_text.v.messages.v.items[0]).color === 'red', 'JSON 写回保留其余字段');
}

console.log('── 2. 压缩层（含编码器）');
const sample = Buffer.from('A'.repeat(70000) + 'Hello 基岩版存档汉化器'.repeat(200));
ok(Buffer.from(U.inflateRaw(U.deflateRawStored(sample))).equals(sample), 'raw-deflate stored 编码往返（跨 65535 块）');
ok(Buffer.from(U.inflateZlib(U.deflateZlib(sample))).equals(sample), 'zlib 编码往返');
ok(U.adler32(sample) === (() => { let a = 1, s = 0; for (const x of sample) { a = (a + x) % 65521; s = (s + a) % 65521; } return ((s << 16) | a) >>> 0; })(), 'adler32');
ok(U.unmaskCrc(U.maskCrc(0x12345678)) === 0x12345678, 'CRC32C mask/unmask');
function snappyLiteral(b) {
  const n = b.length, len = U.writeVar(n);
  const hdr = n <= 60 ? Buffer.from([((n - 1) << 2)]) :
    Buffer.concat([Buffer.from([(59 + (n - 1 <= 0xffff ? 2 : 4)) << 2]), Buf(U.u32(n - 1).subarray(0, n - 1 <= 0xffff ? 2 : 4))]);
  return Buffer.concat([Buf(len), hdr, Buf(b)]);
}
for (const [t, b] of [[0, sample], [1, snappyLiteral(sample)], [2, zlib.deflateSync(sample)], [4, zlib.deflateRawSync(sample)]]) {
  ok(Buffer.from(U.decompressBlock(b, t)).equals(sample), '块解压类型 ' + t);
}
for (const t of [0, 2, 4]) {
  ok(Buffer.from(U.decompressBlock(U.compressBlock(sample, t), t)).equals(sample), '块压缩写出类型 ' + t);
}

console.log('── 3. 原版风格 sstable / MANIFEST / WAL');
const roots = [
  C({ id: S('Sign'), x: I(10), y: I(64), z: I(20),
      Text1: S('Welcome to the Base'), Text2: S('§eKeep out'), Text3: S('Welcome to the Base'),
      CustomName: S('Notice Board'), FrontText: C({ Text: S('Front side text'), TextOwner: S('Steve') }) }),
  C({ id: S('Sign'), x: I(11), y: I(64), z: I(20),
      front_text: C({ messages: Li(T.STRING, ['{"text":"Hello adventurer"}', '{"text":"§lDanger","extra":[{"text":" ahead"}]}']), has_glowing_text: B(1) }),
      back_text: C({ messages: Li(T.STRING, ['{"text":"Back side"}']) }) }),
  C({ id: S('Chest'), x: I(12), y: I(64), z: I(20),
      Items: Li(T.COMPOUND, [{ Name: S('minecraft:written_book'), Count: B(1),
        tag: C({ display: C({ Name: S('Ancient Diary'), Lore: Li(T.STRING, ['A dusty old book']) }),
                 pages: Li(T.COMPOUND, [{ text: S('Page one: the lost city') }]) }) }]) }),
  C({ id: S('CommandBlock'), x: I(13), y: I(64), z: I(20), Command: S('say Hello World') })
];
const beKey = Buffer.concat([Buf(U.u32(0)), Buf(U.u32(0)), Buffer.from([0x31])]);
const beVal = Buf(N.writeRoots(roots));
const actorKey = Buffer.concat([Buffer.from('actorprefix'), Buffer.from([0, 0, 0, 0, 0, 0, 0, 7])]);
const actorVal = Buf(N.writeTag(C({ identifier: S('minecraft:npc'), CustomName: S('Village Guide'),
  InteractiveText: S('Follow me to the castle') })));
const playerKey = Buffer.from('~local_player');
const playerVal = Buf(N.writeTag(C({ CustomName: S('Local Hero'), identifier: S('minecraft:player') })));
const scoreVal = Buf(N.writeTag(C({ objectives: Li(T.COMPOUND, [{ displayname: S('Kill Count') }]) })));
const structVal = Buf(U.deflateZlib(N.writeTag(C({ structureName: S('Ancient Gate'), title: S('Gate of Time') }))));

/* 三个表：不同压缩类型；第一个表含共享前缀的多条键，验证前缀压缩 */
const t1 = L.buildTable([
  { key: beKey, value: beVal, seq: 1 },
  { key: Buffer.concat([Buf(U.u32(0)), Buf(U.u32(0)), Buffer.from([0x32])]), value: Buf(N.writeTag(C({ NameTag: S('Old Mob') }))), seq: 1 },
  { key: Buffer.concat([Buf(U.u32(0)), Buf(U.u32(0)), Buffer.from([0x33])]), value: Buf(N.writeTag(C({ message: S('Pending tick note') }))), seq: 1 }
], { compression: 4 });
const t2 = L.buildTable([{ key: actorKey, value: actorVal, seq: 1 }], { compression: 2 });
const t3 = L.buildTable([{ key: Buffer.from('scoreboard'), value: scoreVal, seq: 1 },
                         { key: Buffer.from('structuretemplate'), value: structVal, seq: 1 }], { compression: 0 });
const e1 = L.readTable(t1), e2 = L.readTable(t2), e3 = L.readTable(t3);
ok(e1.length === 3 && e2.length === 1 && e3.length === 2, '原版风格表读取条目数');
ok(e1.every(e => e.seq === 1 && e.type === 1), 'internal key 序列号/类型');
ok(e1.some(e => Buffer.from(e.key).equals(beKey)), '表内区块键');
const block = L.encodeBlock([{ key: Buffer.from('shared_prefix_a'), value: Buffer.from('1') },
                             { key: Buffer.from('shared_prefix_b'), value: Buffer.from('2') }], 16);
ok(block[0] === 0 && block[1] === 15 && block[19] === 14, 'restart 点 shared=0、后续条目共享 14 字节前缀');
/* 篡改 CRC：strict 必须失败，非 strict 可读 */
const broken = Buffer.from(t1); broken[broken.length - 48 - 5 + 1] ^= 0xff;
let crcCaught = false; try { L.readTable(broken, { strict: true }); } catch (e) { crcCaught = /CRC/.test(e.message); }
ok(crcCaught, 'strict:true 可拦截损坏块');
ok(L.readTable(broken).length === 3, '默认宽容读取：CRC 不匹配不丢整表');

function manifestRecord() {
  const one = (tagNum, ...vs) => Buffer.concat([Buffer.from([tagNum]), ...vs.map(v => Buf(U.writeVar(v)))]);
  const newFile = (f, level) => Buffer.concat([Buffer.from([7]), Buf(U.writeVar(level)), Buf(U.writeVar(f)),
    Buf(U.writeVar(100)), Buf(U.writeVar(0)), Buf(U.writeVar(0))]);
  const edit = Buffer.concat([
    one(2, 3), one(3, 9), one(4, 100), one(9, 0),
    Buffer.concat([Buffer.from([5]), Buf(U.writeVar(0)), Buf(U.writeVar(0))]), // compact pointer
    ...[2, 4, 6].map(f => newFile(f, 0)),
    Buffer.concat([Buffer.from([6]), Buf(U.writeVar(0)), Buf(U.writeVar(5))]), // 删除 000005
    one(1, 8) // comparator
  ]);
  const type = 1, crc = U.maskCrc(U.crc32c(Buffer.concat([Buffer.from([type]), edit])));
  return Buffer.concat([Buf(U.u32(crc)), Buf(U.u16(edit.length)), Buffer.from([type]), edit]);
}
const mf = manifestRecord(), parsedMf = L.parseManifest(mf);
ok(parsedMf.logNumber === 3 && parsedMf.nextFileNumber === 9 && parsedMf.lastSequence === 100, 'MANIFEST 核心字段');
ok(parsedMf.files.has(2) && parsedMf.files.has(4) && parsedMf.files.has(6) && !parsedMf.files.has(5), 'MANIFEST 新增/删除文件');
ok(parsedMf.errors.length === 0, 'MANIFEST 无解析错误');
const wal = L.buildWal([{ key: playerKey, value: playerVal }], 101);
const files = [
  { name: 'CURRENT', data: Buffer.from('MANIFEST-000001\n') },
  { name: 'MANIFEST-000001', data: mf },
  { name: '000002.ldb', data: t1 },
  { name: '000004.ldb', data: t2 },
  { name: '000006.ldb', data: t3 },
  { name: '000008.ldb', data: L.buildTable([], { compression: 4 }) }, // 未登记，应被忽略
  { name: '000003.log', data: Buf(wal.data) },
  { name: '000001.log', data: Buf(L.buildWal([{ key: Buffer.from('stale_key'), value: Buffer.from('x') }], 10).data) }
];
const db = L.open(files);
ok(db.kv.size === 7, 'kv 数量，实际 ' + db.kv.size);
ok(!db.kv.has(U.hex(Buffer.from('stale_key'))) && db.kv.has(U.hex(playerKey)), '恢复规则：旧日志/未登记表忽略');
ok(db.tableErrors.length === 0 && db.logErrors.length === 0, '无解析诊断错误');
ok(db.tables === 4 && db.logs === 2 && db.activeLogs === 1 && !db.usedFallback, '表全读 + 日志主重放集');
ok(db.manifest.files.size === 3, 'VersionEdit 表集合');
/* 日志 CRC 损坏可被诊断 */
{
  const bad = Buffer.from(wal.data); bad[0] ^= 0x55;
  const recs = L.readLogRecords(bad);
  ok(recs.length === 1 && recs.errors.length > 0, 'WAL CRC 不匹配仍宽容读取并记录警告');
  const strictRecs = L.readLogRecords(bad, { strict: true });
  ok(strictRecs.length === 0, 'strict:true 才拦截损坏 WAL 记录');
}
/* 分片：跨多块 + 零长度 FIRST 记录重组 */
{
  const big = []; for (let i = 0; i < 120; i++) big.push({ key: Buffer.from('bigkey-' + i), value: Buffer.alloc(600, 65 + i % 26) });
  const w = L.buildWal(big, 5000), recs = L.readLogRecords(Buf(w.data));
  ok(recs.length === 1 && w.data.length > 65536, '大 WAL 跨块重组');
  const wb = L.parseWriteBatch(recs[0]);
  ok(wb.ops.length === 120 && wb.seq === 5000 && wb.ops.every((o, i) => Buffer.from(o.value).equals(big[i].value)), 'WriteBatch 分片无损');
  const zeroFirst = Buffer.alloc(32768);
  zeroFirst.set(Buffer.from([0, 0, 0, 0]), 0); // 手工构造：见下方 crc 覆盖
  const head = Buffer.alloc(7), frag = Buffer.from('end');
  const t = 4, crc = U.maskCrc(U.crc32c(Buffer.concat([Buffer.from([t]), frag])));
  head.writeUInt32LE(crc, 0); head.writeUInt16LE(frag.length, 4); head[6] = t;
  const blockHead = Buffer.alloc(7);
  const f = 2, crcF = U.maskCrc(U.crc32c(Buffer.from([f])));
  blockHead.writeUInt32LE(crcF, 0); blockHead.writeUInt16LE(0, 4); blockHead[6] = f;
  const log = Buffer.concat([blockHead, Buffer.alloc(32768 - 7), head, frag]);
  const rr = L.readLogRecords(Buffer.concat([log]));
  ok(rr.length === 1 && Buffer.from(rr[0]).equals(frag), '零长度 FIRST + LAST 分片重组');
}

console.log('── 4. 文本提取');
const ex = W.extract(db, {});
const src = ex.entries.map(e => e.source);
for (const want of ['Welcome to the Base', '§eKeep out', 'Notice Board', 'Front side text',
  'Hello adventurer', '§lDanger', ' ahead', 'Back side', 'Ancient Diary',
  'A dusty old book', 'Page one: the lost city', 'Village Guide', 'Follow me to the castle',
  'Local Hero', 'Old Mob', 'Pending tick note', 'Kill Count', 'Ancient Gate', 'Gate of Time', 'say Hello World']) {
  ok(src.includes(want), '应提取: ' + want);
}
ok(!src.includes('Steve'), 'TextOwner 不提取');
ok(!src.includes('minecraft:written_book') && !src.includes('minecraft:npc'), '标识符不提取');
ok(ex.entries.filter(e => e.kind === '告示牌').length >= 9, '告示牌分类');
ok(ex.entries.some(e => e.kind === '命令方块'), '命令方块分类');
ok(ex.entries.some(e => e.context.includes('正面')) && ex.entries.some(e => e.context.includes('背面')), '正/背面语境');
ok(ex.entries.some(e => e.context.includes('第1行')) && ex.entries.some(e => e.context.includes('槽位1')), '行号/槽位语境');
ok(ex.decoded.has(U.hex(Buffer.from('structuretemplate'))), 'zlib 包装值解码');
ok(ex.errors.length === 0, '解码无错误');
const ki = W.keyInfo(Buffer.concat([Buf(U.u32(3)), Buf(U.u32(-4)), Buf(U.u32(1)), Buffer.from([0x2f, 0xfe])]));
ok(ki.dim === 1 && ki.x === 3 && ki.z === -4 && ki.subY === 254 && ki.desc.includes('Y-2'), '维度/负坐标/子区块 Y 键解析');
ok(W.keyInfo(Buffer.from('digp')).nbt === false, 'digp 摘要键不按 NBT 解析');

console.log('── 5. 翻译包导出 / 导入 / diff');
const worldFiles = files.map(f => ({ name: 'db/' + f.name, data: f.data })).concat([
  { name: 'level.dat', data: levelDat }, { name: 'levelname.txt', data: Buffer.from('Test World\n') }]);
const stats = W.stats(ex, db, worldFiles);
const pack = F.makePack(ex, stats, true);
ok(pack.entries.length < ex.entries.length, '按原文去重');
ok(pack.meta.format === 'mcbe-translation-pack/2', '包格式版本');
for (const e of pack.entries) e.target = '译:' + e.source;   // 模拟 AI 填好译文
for (const fmt of ['json', 'jsonl', 'csv', 'po', 'md', 'txt']) {
  const r = F.exportPack(pack, fmt);
  ok(r.data.length > 20, '导出 ' + fmt);
  const text = Buffer.from(r.data).toString('utf8');
  let p;
  if (fmt === 'jsonl') p = F.parsePack(pack.entries.map(e => JSON.stringify({ id: e.id, source: e.source, target: '译:' + e.source })).join('\n'), 'x.jsonl');
  else if (fmt === 'json') p = F.parsePack('```json\n' + JSON.stringify({ entries: pack.entries }) + '\n```', 'x.json');
  else if (fmt === 'csv') {
    const head = '\ufeffid,source,target,kind,context\r\n';
    const rows = pack.entries.map(e => [e.id, '"' + e.source.replace(/"/g, '""') + '"', '"译:' + e.source + '"', e.kind, '"ctx"'].join(',')).join('\r\n');
    p = F.parsePack(head + rows, 'x.csv');
  } else if (fmt === 'po') {
    const body = pack.entries.map(e => '#: ' + e.id + '\nmsgid ' + JSON.stringify(e.source) + '\nmsgstr ' + JSON.stringify('译:' + e.source) + '\n').join('\n');
    p = F.parsePack(body, 'x.po');
  } else if (fmt === 'md') {
    const body = '| id | 原文 | 译文 | 类型 |\n| --- | --- | --- | --- |\n' +
      pack.entries.map(e => '| ' + e.id + ' | ' + e.source + ' | 译:' + e.source + ' | ' + e.kind + ' |').join('\n');
    p = F.parsePack(body, 'x.md');
  } else {
    p = F.parsePack(pack.entries.map(e => e.id + '=译:' + e.source).join('\n'), 'x.txt');
  }
  ok(p.byId.get(pack.entries[0].id) === '译:' + pack.entries[0].source, fmt + ' 导入命中');
  ok(p.count >= pack.entries.length - 1, fmt + ' 导入条数');
}
{
  const p = F.parsePack(JSON.stringify(Object.fromEntries(pack.entries.map(e => [e.id, '译:' + e.source]))), 'map.json');
  ok(p.count === pack.entries.length, '{id:译文} 映射导入');
  const tsv = 'id\tsource\ttarget\n' + pack.entries.map(e => e.id + '\t' + e.source + '\t译:' + e.source).join('\n');
  const q = F.parsePack(tsv, 'x.tsv');
  ok(q.byId.get(pack.entries[0].id) === '译:' + pack.entries[0].source, 'TSV/Excel 粘贴导入');
  const d = F.diff(pack, p);
  ok(d.total === pack.entries.length && d.unknown.length === 0 && d.missing === 0, 'diff 报告');
  const d2 = F.diff(pack, F.parsePack(JSON.stringify([{ id: 'ffffffff', target: 'x' }]), 'x.json'));
  ok(d2.unknown.length === 1 && d2.missing > 0, 'diff 未知 id 与缺译');
}

console.log('── 6. 译文回写、roundtrip 与重放校验');
const byId = new Map(pack.entries.map(e => [e.id, '译:' + e.source]));
const bySource = new Map(pack.entries.map(e => [e.source, '译:' + e.source]));
const res = W.patch(db, ex, byId, bySource);
ok(res.puts.length >= 5, '生成 puts ' + res.puts.length);
ok(res.logName === '000010.log', '补丁编号 ' + res.logName);
ok(res.roundtrip.failed === 0 && res.roundtrip.checked > 10, '逐路径 roundtrip 自检');
ok(res.failures.length === 0, '无回写警告');
ok(res.puts.some(p => Buffer.from(p.key).equals(Buffer.from('structuretemplate')) && p.value[0] === 0x78), 'zlib 包装值可回写');
const expected = new Map();
for (const e of ex.entries) { const t = byId.get(e.id) !== undefined ? byId.get(e.id) : bySource.get(e.source); expected.set(e.id, t === undefined ? e.source : t); }
const v = W.verify(files, res, expected, {});
ok(v.hit === v.total && v.mismatches.length === 0, '重放校验 ' + v.hit + '/' + v.total);
const s2 = v.db ? W.extract(v.db, {}).entries.map(e => e.source) : [];
ok(s2.includes('译:Welcome to the Base'), '1.19 Text1 回写');
ok(s2.includes('译:Hello adventurer'), '1.20 JSON 文本回写');
ok(s2.includes('译:Village Guide'), 'actorprefix 实体回写');
ok(s2.includes('译:Local Hero'), 'WAL 内键值覆盖');
ok(!s2.includes('§lDanger') && s2.includes('译:§lDanger'), 'JSON 叶子替换且 § 格式码保留');
ok(s2.includes('译:Back side') && s2.includes('译:Gate of Time'), '背面文本与 zlib 包装值回写');
{
  const put = res.puts.find(p => Buffer.from(p.key).equals(beKey));
  const rr = N.readRoots(put.value);
  ok(Buffer.from(N.writeRoots(rr.roots.map(r => r.tag))).equals(Buf(put.value)), 'NBT 重序列化逐字节无损');
}

console.log('── 7. ZIP / mcworld 容器');
{
  const patched = worldFiles.filter(f => f.name !== 'db/' + res.logName).concat([{ name: 'db/' + res.logName, data: Buf(res.data) }]);
  for (const method of [0, 8]) {
    const zip = U.zipWrite(patched, { method }), back = U.zipRead(zip);
    ok(back.length === patched.length, 'ZIP 条目数 method=' + method);
    ok(back.some(f => f.name === 'db/' + res.logName), 'ZIP 内含补丁 method=' + method);
    ok(Buffer.from(back.find(f => f.name === 'level.dat').data).equals(levelDat), 'ZIP 内容无损 method=' + method);
  }
  const items = [{ name: 'level.dat', data: levelDat }, { name: 'db/' + res.logName, data: Buf(res.data) }];
  const locals = [], centrals = []; let off = 0;
  for (const f of items) {
    const name = Buffer.from(f.name), data = Buf(f.data), c = zlib.deflateRawSync(data), crc = U.crc32(data);
    const lh = Buffer.alloc(30 + name.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(c.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); name.copy(lh, 30); locals.push(lh, c);
    const ch = Buffer.alloc(46 + name.length);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(c.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42); name.copy(ch, 46); centrals.push(ch); off += lh.length + c.length;
  }
  const cd = Buffer.concat(centrals), eo = Buffer.alloc(22);
  eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(items.length, 8); eo.writeUInt16LE(items.length, 10);
  eo.writeUInt32LE(cd.length, 12); eo.writeUInt32LE(off, 16);
  const back2 = U.zipRead(Buffer.concat([...locals, cd, eo]));
  ok(back2.length === items.length && Buffer.from(back2.find(f => f.name === 'db/' + res.logName).data).equals(Buf(res.data)), '真实 deflate 压缩 mcworld 读取');
}

console.log('── 8. 界面静态检查');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'style.css'), 'utf8');
const app = fs.readFileSync(path.join(base, 'app.js'), 'utf8');
const symbols = new Set([...html.matchAll(/<symbol id="([^"]+)"/g)].map(m => m[1]));
const uses = [...html.matchAll(/<use href="#([^"]+)"/g)].map(m => m[1]);
ok(symbols.size >= 20, '矢量图标库规模 ' + symbols.size);
ok(uses.every(u => symbols.has(u)), '所有图标引用都有对应 symbol');
ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html.replace(/[⌘]/g, '')), 'HTML 无 emoji');
ok(/backdrop-filter/.test(css) && /-webkit-backdrop-filter/.test(css), '毛玻璃 backdrop-filter 双前缀');
ok(/saturate\(/.test(css) && /inset 0 1px 0 rgba\(255,255,255/.test(css), '液态玻璃高光层');
ok(/feTurbulence/.test(css), '细噪点纹理');
ok(/@media \(prefers-reduced-motion/.test(css), '无障碍动效降级');
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
const refs = new Set([...app.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]));
ok([...refs].every(r => ids.has(r)), 'app.js 引用的 DOM id 全部存在（' + refs.size + ' 个）');
ok(/js\/(util|nbt|leveldb|world|formats|app)\.js/.test(html), '脚本按序加载');

console.log('── 9. 性能基线');
{
  const many = [];
  for (let i = 0; i < 200; i++) many.push(C({ id: S('Sign'), Text1: S('Line alpha ' + i), Text2: S('Line beta ' + i),
    Text3: S('Line gamma ' + i), Text4: S('Line delta ' + i), CustomName: S('Board ' + i) }));
  const fake = L.buildTable([{ key: beKey, value: Buf(N.writeRoots(many)), seq: 1 }]);
  const fdb = L.open([{ name: 'CURRENT', data: Buffer.from('MANIFEST-000001\n') },
    { name: 'MANIFEST-000001', data: mf }, { name: '000002.ldb', data: fake }]);
  const t = Date.now(); const manyEx = W.extract(fdb, {}); const ms = Date.now() - t;
  ok(manyEx.entries.length >= 1000, '批量提取 ' + manyEx.entries.length + ' 处文本');
  ok(ms < 5000, '批量提取耗时 ' + ms + 'ms');
  const t2 = Date.now(); const r = W.patch(fdb, manyEx, new Map(manyEx.entries.map(e => [e.id, '译:' + e.source])), new Map()); const ms2 = Date.now() - t2;
  ok(r.puts.length === 1 && r.roundtrip.failed === 0 && ms2 < 8000, '批量回写 ' + ms2 + 'ms');
}

console.log('── 10. 真实故障回归（解析不出键值 / 载入成功却没文本）');
{
  const signRoot = { t: T.COMPOUND, v: { id: S('Sign'), Text1: S('Hello Adventurer'),
    front_text: C({ messages: Li(T.STRING, ['{"text":"Welcome"}']) }) } };
  const ckey = Buffer.concat([Buf(U.u32(0)), Buf(U.u32(0)), Buffer.from([0x31])]);
  const val = Buf(N.writeRoots([signRoot]));

  /* ① 非标准 CRC 实现的表：不能整表丢弃 */
  const t = Buffer.from(L.buildTable([{ key: ckey, value: val, seq: 1 }], { compression: 4 }));
  const footer = t.subarray(t.length - 48);
  let o = 0, a, b, io, isz;
  [a, o] = U.readVar(footer, 0); [b, o] = U.readVar(footer, o);   // metaindex handle
  [io, o] = U.readVar(footer, o); [isz, o] = U.readVar(footer, o); // index handle
  const idx = U.decompressBlock(t.subarray(io, io + isz), t[io + isz]);
  let p = 0, s1, s2, s3;
  [s1, p] = U.readVar(idx, p); [s2, p] = U.readVar(idx, p); [s3, p] = U.readVar(idx, p);
  p += s2; const iv = idx.subarray(p, p + s3);
  let doff, dsz, q = 0; [doff, q] = U.readVar(iv, 0); [dsz, q] = U.readVar(iv, q);
  t[doff + dsz + 2] ^= 0x11;                  // 篡改数据块 trailer 的 CRC
  const dbA = L.open([{ name: '000002.ldb', data: t }]);
  ok(dbA.kv.size === 1, '非标准 CRC 表仍能还原键值');
  ok(W.extract(dbA, {}).entries.length >= 2, '非标准 CRC 表仍能抓到文本');
  ok(dbA.crcWarnings.length > 0, 'CRC 差异被记录为诊断警告');

  /* ② MANIFEST 被截断 / 只登记部分表：其余表不能被过滤 */
  const mfPartial = Buffer.concat([Buffer.from([2]), Buf(U.writeVar(3)),
    Buffer.from([7]), Buf(U.writeVar(0)), Buf(U.writeVar(999)), Buf(U.writeVar(10)), Buf(U.writeVar(0)), Buf(U.writeVar(0))]);
  const type = 1, crc = U.maskCrc(U.crc32c(Buffer.concat([Buffer.from([type]), mfPartial])));
  const mfRec = Buffer.concat([Buf(U.u32(crc)), Buf(U.u16(mfPartial.length)), Buffer.from([type]), mfPartial]);
  const dbB = L.open([
    { name: 'CURRENT', data: Buffer.from('MANIFEST-000001\n') },
    { name: 'MANIFEST-000001', data: mfRec },
    { name: '000002.ldb', data: L.buildTable([{ key: ckey, value: val, seq: 1 }], { compression: 4 }) }
  ]);
  ok(dbB.kv.size === 1 && W.extract(dbB, {}).entries.length >= 2, 'MANIFEST 登记不全不丢表');

  /* ③ 数据全在未 compaction 的 .log 里，且 MANIFEST.logNumber 异常大 */
  const mfBigBody = Buffer.concat([Buffer.from([2]), Buf(U.writeVar(999)), Buffer.from([3]), Buf(U.writeVar(9))]);
  const crcBig = U.maskCrc(U.crc32c(Buffer.concat([Buffer.from([type]), mfBigBody])));
  const mfBig = Buffer.concat([Buf(U.u32(crcBig)), Buf(U.u16(mfBigBody.length)), Buffer.from([type]), mfBigBody]);
  const dbC = L.open([
    { name: 'CURRENT', data: Buffer.from('MANIFEST-000001\n') },
    { name: 'MANIFEST-000001', data: mfBig },
    { name: '000003.log', data: Buf(L.buildWal([{ key: ckey, value: val }], 50).data) }
  ]);
  ok(dbC.usedFallback === true && dbC.kv.size === 1, '旧日志兜底重放生效');
  ok(W.extract(dbC, {}).entries.length >= 2, '未 compaction 存档也能抓到文本');

  /* ④ 超长字符串（>32767 字节）不再让 NBT 错位 */
  const longText = 'Long lore text 漫长的说明文字 '.repeat(1400);
  const longTag = C({ id: S('Sign'), Text1: S(longText), Text2: S('After long string') });
  const longVal = Buf(N.writeRoots([longTag]));
  ok(N.readRoots(longVal).roots[0].tag.v.Text1.v === longText, '超长 TAG_String 往返');
  ok(N.readRoots(longVal).roots[0].tag.v.Text2.v === 'After long string', '超长字符串后续字段不错位');
  const dbD = L.open([{ name: '000002.ldb', data: L.buildTable([{ key: ckey, value: longVal, seq: 1 }]) }]);
  ok(W.extract(dbD, {}).entries.some(e => e.source === 'After long string'), '超长字符串后字段仍可提取（不错位）');

  /* ⑤ 结构感知兜底：未知键名但位于 front_text/messages 容器下 */
  const odd = C({ id: S('Sign'), front_text: C({ messages: Li(T.STRING, ['Plain front message']), odd_field: S('Odd but visible') }) });
  const dbE = L.open([{ name: '000002.ldb', data: L.buildTable([{ key: ckey, value: Buf(N.writeRoots([odd])), seq: 1 }]) }]);
  const eE = W.extract(dbE, {}).entries.map(e => e.source);
  ok(eE.includes('Plain front message'), 'messages 纯文本也能抓到');
  ok(eE.includes('Odd but visible'), '文本容器内未知键名兜底提取');

  /* ⑥ 尾部带较多填充的 NBT 值 */
  const padded = Buffer.concat([Buf(N.writeRoots([signRoot])), Buffer.alloc(64, 0)]);
  const dec = W.decodeValue(padded);
  ok(dec.roots.length === 1 && dec.partial === true, '大 trailing 不导致整条记录作废');
  const dbF = L.open([{ name: '000002.ldb', data: L.buildTable([{ key: ckey, value: padded, seq: 1 }]) }]);
  ok(W.extract(dbF, {}).entries.length >= 2, '带填充的值仍可提取');

  /* ⑦ patch 不污染 ex.decoded 缓存，可重复生成 */
  const exG = W.extract(dbA, {});
  const before = N.writeRoots(exG.decoded.get(U.hex(ckey)).roots);
  const m = new Map(exG.entries.map(e => [e.id, '译:' + e.source]));
  const r1 = W.patch(dbA, exG, m, new Map());
  const after = N.writeRoots(exG.decoded.get(U.hex(ckey)).roots);
  ok(Buffer.from(before).equals(Buffer.from(after)), '回写不污染解码缓存');
  const r2 = W.patch(dbA, exG, m, new Map());
  ok(Buffer.from(r1.data).equals(Buffer.from(r2.data)), '重复生成补丁结果一致');

  /* ⑧ 原始记录检查器 */
  const rows = W.inspect(dbA, 10);
  ok(rows.length === 1 && rows[0].roots === 1 && rows[0].valueLen > 0, 'W.inspect 输出可诊断样本');
  const st = W.stats(exG, dbA, []);
  ok(st.stringTags > 0 && st.crcWarnings.length > 0, 'stats 携带新诊断字段');
}

console.log('── 11. 真实风格 .mcworld 集成链路');
{
  const signRoot = C({ id: S('Sign'), x: I(4), y: I(70), z: I(9),
    front_text: C({ messages: Li(T.STRING, ['{"text":"Enter the castle"}', '§cBeware']) }),
    back_text: C({ messages: Li(T.STRING, ['{"text":"Exit"}']) }),
    CustomName: S('Gate Sign') });
  const ckey = Buffer.concat([Buf(U.u32(0)), Buf(U.u32(0)), Buffer.from([0x31])]);
  const tbl = L.buildTable([{ key: ckey, value: Buf(N.writeRoots([signRoot])), seq: 7 }], { compression: 4 });
  /* 外层世界目录 + deflate 压缩 ZIP + 无 level.dat */
  const inner = [
    { name: 'MyWorld/db/CURRENT', data: Buffer.from('MANIFEST-000001\n') },
    { name: 'MyWorld/db/MANIFEST-000001', data: Buffer.from([0, 0, 0, 0, 0, 0, 0]) },
    { name: 'MyWorld/db/000002.ldb', data: tbl },
    { name: 'MyWorld/levelname.txt', data: Buffer.from('MyWorld\n') }
  ];
  const z = U.zipWrite(inner, { method: 8 });
  const read = U.zipRead(z);
  ok(read.length === inner.length && !read.skipped.length, 'deflate mcworld 读取完整');
  /* 模拟 normalize 的外层剥离 */
  const first = read[0].name.split('/')[0];
  const stripped = read.map(f => ({ name: f.name.slice(first.length + 1), data: f.data }));
  const dbf = stripped.filter(f => /^db\//.test(f.name)).map(f => ({ name: f.name.slice(3), data: f.data }));
  ok(dbf.length === 3, '剥层后 db/ 可见');
  const db = L.open(dbf);
  ok(db.kv.size === 1, '集成：键值可还原');
  const ex = W.extract(db, {});
  const got = ex.entries.map(e => e.source);
  ok(got.includes('Enter the castle') && got.includes('§cBeware') && got.includes('Exit') && got.includes('Gate Sign'), '集成：告示牌文本齐全');
  const pack = F.makePack(ex, W.stats(ex, db, stripped), true);
  const fmt = F.exportPack(pack, 'jsonl');
  ok(fmt.ext === 'jsonl', '集成：可导出翻译包');
  const m = new Map(pack.entries.map(e => [e.id, '译:' + e.source]));
  const res = W.patch(db, ex, m, new Map());
  const expected = new Map(); for (const e of ex.entries) expected.set(e.id, m.get(e.id) || e.source);
  const v = W.verify(dbf, res, expected, {});
  ok(v.hit === v.total, '集成：补丁重放校验通过');
  const out = U.zipWrite(stripped.concat([{ name: 'db/' + res.logName, data: Buf(res.data) }]));
  ok(U.zipRead(out).length === stripped.length + 1, '集成：汉化版 mcworld 可打包');
}

console.log('── 12. CRC 风格自适应');
{
  const key = Buffer.from('some_key'), val = Buffer.from('payload');
  for (const style of ['masked-crc32c', 'plain-crc32c', 'plain-crc32', 'masked-crc32']) {
    const w = L.buildWal([{ key, value: val }], 77, { crcStyle: style });
    const recs = L.readLogRecords(Buf(w.data));
    ok(recs.crcStyle === style, '探测 CRC 风格 ' + style);
    ok(recs.length === 1 && recs.errors.length === 0, style + ' 记录可被宽容读取');
    const db = L.open([{ name: '000003.log', data: Buf(w.data) }]);
    ok(db.crcStyle === style || (style === 'plain-crc32c' && db.crcStyle === 'plain-crc32c'), style + ' 风格传递到 open');
    ok(db.kv.size === 1, style + ' 键值可还原');
  }
  const dbS = L.open([{ name: '000003.log', data: Buf(L.buildWal([{ key, value: val }], 5, { crcStyle: 'plain-crc32' }).data) }]);
  const exS = W.extract(dbS, {});
  const w2 = W.patch(dbS, exS, new Map(), new Map()); // 无译文
  ok(!!w2, '无译文时不生成 puts 仍返回结构');
}

await SYSTEM13(html, css, app);
await DEPLOY14(html);
}
function save13Stub() {}
MAIN().then(() => { console.log(`\n✅ 全部通过：${pass} 项断言 · ${Date.now() - t0}ms`); },
  (e) => { console.error('\n❌ ' + (e && e.stack || e)); process.exit(1); });

async function SYSTEM13(html, css, app) {
console.log('── 13. 系统保存层回归（showSaveFilePicker 主路径 + 系统下载兜底）');
  const src = fs.readFileSync(path.join(base, 'save.js'), 'utf8');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  ok(/showSaveFilePicker/.test(src) && /createWritable/.test(src), '主路径为系统另存为对话框');
  ok(!/showDirectoryPicker/.test(src) && !/MTSave|MTJSBridge|Base64 文本框|复制到剪贴板/.test(src), '无 MT 适配版残留');
  ok(/const picker = global\.showSaveFilePicker\(/.test(src), '另存为在 await 之前同步调用（保住用户手势）');
  ok(/AbortError/.test(src) && /cancelled: true/.test(src), '用户取消被正确处理');
  ok(/createObjectURL/.test(src) && /a\.download = name/.test(src), '系统下载管理器兜底');
  ok(/manualLink/.test(src), '提供可见下载链接兜底');
  ok(/js\/save\.js/.test(html), 'index.html 已引入 save.js');
  ok((app.match(/Save\.save\(/g) || []).length === 1 && /deliver\(/.test(app), '三处导出统一走 deliver → Save.save');
  ok(!/U\.download\(/.test(app), 'app.js 不再直接触发锚点下载');
  ok(/fallbackLink/.test(html) && /showFallbackLink/.test(app), '界面有「没弹出保存？点这里直接下载」兜底');
  ok(/Save\.modeLabel\(\)|Save\.env\.usablePicker/.test(app), '诊断日志写入保存方式探测结果');
  ok(/系统「另存为」|系统另存为/.test(readme), 'README 说明已同步');

  // 伪浏览器实跑：加载 save.js，模拟系统对话框
  function loadSave(picker, hasPicker) {
    const fake = {
      isSecureContext: true, location: { protocol: 'http:', hostname: '127.0.0.1' },
      document: { createElement: () => ({ style: {}, href: '', download: '', click() {}, remove() {} }), body: { appendChild() {} } },
      Blob: globalThis.Blob, URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
      TextEncoder: globalThis.TextEncoder
    };
    fake.self = fake; fake.top = fake;
    if (hasPicker) fake.showSaveFilePicker = picker;
    new Function('globalThis', src)(fake);
    return fake.Save;
  }
  let written = null, syncCalled = false;
  const Sv = loadSave((opts) => {
    syncCalled = true;
    return Promise.resolve({
      name: opts.suggestedName,
      createWritable: async () => ({
        write: async (b) => { written = b; }, close: async () => {}, abort: async () => {}
      })
    });
  }, true);
  const p = Sv.save('{"a":1}', '世界_翻译包.json', 'application/json');
  ok(syncCalled, '调用瞬间即唤起系统另存为（未丢失点击手势）');
  const r1 = await p;
  ok(r1.ok && r1.via === 'picker' && r1.path === '世界_翻译包.json', '另存为写入成功并返回文件名');
  ok(written && await written.text() === '{"a":1}', '写入内容与导出数据一致');
  ok(Sv.modeLabel() === '系统另存为对话框' && Sv.env.usablePicker, '能力探测识别为系统另存为');

  const SvCancel = loadSave(() => Promise.reject(Object.assign(new Error('cancel'), { name: 'AbortError' })), true);
  const r2 = await SvCancel.save('x', 'a.txt');
  ok(r2.cancelled === true && !r2.ok, '点取消：干净结束，不偷偷降级');

  const SvFail = loadSave(() => Promise.reject(new Error('picker broken')), true);
  const r3 = await SvFail.save('x', 'a.txt');
  ok(r3.ok && r3.via === 'anchor', '系统另存为失败 → 自动交给系统下载管理器');
  ok(SvFail.manualLink() && SvFail.manualLink().name === 'a.txt', '生成可见下载链接供手动点');
  ok(/picker broken/.test(r3.warn), '降级原因写入状态提示');

  const SvNo = loadSave(null, false);
  const r4 = await SvNo.save('x', 'a.txt');
  ok(r4.ok && r4.via === 'anchor' && SvNo.modeLabel() === '系统下载管理器', '无 API 环境直接用系统下载管理器');
}

async function DEPLOY14(html) {
console.log('── 14. 一条龙部署脚本（start.sh / starssh 实跑）');
  const cp = require('child_process'), http = require('http'), os = require('os');
  const root = path.join(__dirname, '..');
  const sh = path.join(root, 'start.sh'), alias = path.join(root, 'starssh');
  const src = fs.readFileSync(sh, 'utf8');
  ok(fs.existsSync(sh) && fs.existsSync(alias), 'start.sh 与 starssh 均存在');
  ok(src === fs.readFileSync(alias, 'utf8'), '两个入口内容完全一致');
  cp.execFileSync('sh', ['-n', sh]); cp.execFileSync('sh', ['-n', alias]);
  ok(true, 'sh -n 语法检查通过');
  for (const c of ['install', 'deploy', 'start', 'stop', 'restart', 'status', 'logs', 'url', 'open', 'help'])
    ok(src.indexOf(c) >= 0, '命令齐备：' + c);
  ok(/PORT=8080/.test(src) && /HOST=127\.0\.0\.1/.test(src), '默认端口与本地绑定');
  ok(/--url/.test(src) && /--port/.test(src) && /--host/.test(src) && /--no-install/.test(src), '参数齐备');
  ok(/pkg_manager|termux|apt-get|apk add|dnf|yum|brew/.test(src), '包管理器自适应');
  ok(/busybox httpd/.test(src) && /http\.server/.test(src) && /NODE_SRV|node/.test(src), '三种运行时兜底');
  const help = cp.execFileSync('sh', [sh, 'help'], { encoding: 'utf8' });
  ok(/MT 管理器 \+ Termux/.test(help) && /一条龙/.test(help), 'help 输出含 MT 说明');
  ok(/sh start\.sh|starssh/.test(html), '界面提示本地部署方式');
  ok(/## 一条龙本地部署/.test(fs.readFileSync(path.join(root, 'README.md'), 'utf8')), 'README 有部署章节');

  // 真实启停：复制工具到临时目录，起服务，HTTP 取文件，停止
  const tmp = fs.mkdtempSync(path.join(os.tmpdir ? os.tmpdir() : '/data/workspace', 'mcbe-dep-'));
  const port = 21000 + Math.floor(Math.random() * 8000);
  const run = (...a) => cp.execFileSync('sh', [path.join(tmp, 'start.sh'), ...a], { encoding: 'utf8', timeout: 30000 });
  try {
    for (const f of ['start.sh', 'starssh', 'index.html', 'README.md', 'css/style.css',
      'js/util.js', 'js/nbt.js', 'js/leveldb.js', 'js/world.js', 'js/formats.js', 'js/save.js', 'js/app.js']) {
      const d = path.join(tmp, f); fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(path.join(root, f), d);
    }
    const out = run('--port', String(port), '--no-install');
    ok(/一条龙部署/.test(out) && /服务已就绪/.test(out), '一条龙实跑：安装检查→补齐→启动');
    ok(/http:\/\/127\.0\.0\.1:/.test(out), '打印访问地址');
    const get = p => new Promise((res, rej) => {
      http.get({ host: '127.0.0.1', port, path: p, timeout: 3000 }, r => {
        let d = ''; r.on('data', x => d += x); r.on('end', () => res({ code: r.statusCode, body: d }));
      }).on('error', rej);
    });
    const idx = await get('/');
    ok(idx.code === 200 && /MCBE Localizer|基岩版存档/.test(idx.body), 'HTTP 根路径返回主入口');
    const js = await get('/js/save.js');
    ok(js.code === 200 && /showSaveFilePicker/.test(js.body), 'HTTP 可读取系统保存层');
    const js2 = await get('/js/app.js');
    ok(js2.code === 200 && /Save\.save\(/.test(js2.body), 'HTTP 可读取走系统保存层的主逻辑');
    const st = run('status', '--port', String(port));
    ok(/运行中/.test(st) && /端口可访问/.test(st), 'status 报告运行中与端口可访问');
    ok(/下载|MT/.test(await get('/').then(r => r.body)), '部署版页面仍含保存/部署提示');
    const lg = run('logs', '--port', String(port));
    ok(typeof lg === 'string', 'logs 可读');
    const st2 = run('stop', '--port', String(port));
    ok(/已停止/.test(st2), 'stop 正常停止');
    ok(/未运行/.test(run('status', '--port', String(port))), '停止后状态为未运行');
  } finally {
    try { run('stop', '--port', String(port)); } catch (e) {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
