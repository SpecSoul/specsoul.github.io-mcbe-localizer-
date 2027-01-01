/* MCBE 存档汉化器 · 翻译包层 (v2)
   导出：JSON / JSONL / CSV / PO / Markdown / TXT（AI 与表格工具都能吃）
   导入：自动剥离 AI 代码块、JSONL、TSV、纯文本 id=译文、{id:译文} 映射、PO 多行、BOM、Excel 粘贴
   附带 diff 报告，明确「未翻 / 未知 id / 与原文相同」。 */
(function (root) {
  'use strict';
  const M = root.MCBE = root.MCBE || {};
  const U = M.util;
  const F = M.formats = {};
  F.VERSION = '2.0';

  F.PROMPT = [
    '你是《我的世界》基岩版存档本地化助手。下面是存档文本清单，把 source 翻译成简体中文填入 target。',
    '',
    '硬性规则：',
    '1. id 必须原样保留，不新增、不删除、不重排；只填 target / msgstr / 译文列。',
    '2. 保留 § 开头的颜色与格式代码（§e §l §r 等）、\\n 换行、数字与标点位置；只替换自然语言。',
    '3. 不翻译：命名空间（minecraft:xxx）、命令名与选择器、玩家名、UUID/数字 ID、翻译键（chat.type.text 这类）、方块状态值。',
    '4. 若原文是 JSON 文本组件里的叶子，译文仍为纯文本，不要自己补 JSON 结构或引号。',
    '5. 告示牌每行很短（约 15 字符宽），译文尽量简短；物品名、书页、NPC 对话可按中文习惯润色。',
    '6. 拿不准的条目 target 留空，不要编造；命令类文本建议人工复核。',
    '7. 只输出与输入相同格式的数据，不要输出解释、标题或 Markdown 代码块外的多余文字。',
    '',
    'context 字段含维度、区块坐标、方块实体/实体类型、正反面与行号，用来判断语境；kind 是文本类别。'
  ].join('\n');

  F.makePack = function (ex, stats, dedup) {
    const groups = new Map();
    for (const e of ex.entries) {
      const k = dedup ? 'S:' + e.source : 'E:' + e.id;
      let g = groups.get(k);
      if (!g) {
        g = { id: dedup ? U.hash('src:' + e.source) : e.id, source: e.source, target: '', kind: e.kind,
              context: e.context, count: 0, occurrences: [] };
        groups.set(k, g);
      }
      g.count++;
      g.occurrences.push({ id: e.id, key: e.key, root: e.root, path: e.path });
    }
    const entries = [...groups.values()];
    return {
      meta: {
        tool: 'MCBE 存档汉化器', format: 'mcbe-translation-pack/2',
        generated: new Date().toISOString(),
        levelFormatVersion: stats.levelVersion,
        records: stats.records, nbtRecords: stats.nbtRecords,
        texts: stats.texts, entries: entries.length, dedup: !!dedup
      },
      prompt: F.PROMPT,
      entries
    };
  };

  const csvEsc = s => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
  F.exportPack = function (pack, fmt) {
    const E = pack.entries;
    if (fmt === 'json') return { data: U.utf8(JSON.stringify(pack, null, 2)), ext: 'json', mime: 'application/json' };
    if (fmt === 'jsonl') {
      const lines = E.map(e => JSON.stringify({ id: e.id, source: e.source, target: '', kind: e.kind, context: e.context }));
      return { data: U.utf8(lines.join('\n') + '\n'), ext: 'jsonl', mime: 'application/x-ndjson' };
    }
    if (fmt === 'csv') {
      const rows = [['id', 'source', 'target', 'kind', 'context'].join(',')];
      for (const e of E) rows.push([e.id, e.source, '', e.kind, e.context].map(csvEsc).join(','));
      return { data: U.concat([new Uint8Array([0xef, 0xbb, 0xbf]), U.utf8(rows.join('\r\n') + '\r\n')]), ext: 'csv', mime: 'text/csv' };
    }
    if (fmt === 'po') {
      const out = ['msgid ""', 'msgstr ""', '"Project-Id-Version: MCBE world\\n"', '"Content-Type: text/plain; charset=UTF-8\\n"', ''];
      for (const e of E) out.push('#. ' + e.kind + ' | ' + e.context, '#: ' + e.id, 'msgid ' + JSON.stringify(e.source), 'msgstr ""', '');
      return { data: U.utf8(out.join('\n')), ext: 'po', mime: 'text/x-po' };
    }
    if (fmt === 'md') {
      const out = ['# MCBE 存档翻译表', '', '> 填好「译文」列再导入；id 不要改。', '',
        '| id | 原文 | 译文 | 类型 / 语境 |', '| --- | --- | --- | --- |'];
      for (const e of E) out.push('| ' + e.id + ' | ' + String(e.source).replace(/\|/g, '\\|').replace(/\n/g, '<br>') + ' |  | ' +
        (e.kind + ' · ' + e.context).replace(/\|/g, '\\|') + ' |');
      return { data: U.utf8(out.join('\n') + '\n'), ext: 'md', mime: 'text/markdown' };
    }
    if (fmt === 'txt') {
      const out = ['# 每行一条：id=译文（# 开头为注释，可整段贴给 AI）', ...E.map(e => e.id + '=' + e.source + '  # 待译')];
      return { data: U.utf8(out.join('\n') + '\n'), ext: 'txt', mime: 'text/plain' };
    }
    throw new Error('未知导出格式 ' + fmt);
  };

  /* ---------- 导入 ---------- */
  function put(byId, bySource, id, source, target) {
    if (target === undefined || target === null) return;
    target = String(target); if (!target) return;
    if (id) byId.set(id, target);
    if (source !== undefined && source !== null && source !== '') bySource.set(String(source), target);
  }
  function takeTarget(o) {
    for (const k of ['target','msgstr','translation','translated','译文','汉化','zh','zh_CN','zh-CN','result','输出','翻译']) {
      if (o[k] !== undefined && o[k] !== null && o[k] !== '') return String(o[k]);
    }
    return undefined;
  }
  function takeSource(o) {
    for (const k of ['source','msgid','原文','original','text','en']) if (o[k] !== undefined && o[k] !== null) return String(o[k]);
    return undefined;
  }
  function csvRows(text, sep) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === sep) { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }
  const poUnquote = s => { try { return JSON.parse(s); } catch (e) { return s.replace(/^"|"$/g, ''); } };
  function parsePo(text) {
    const lines = text.split(/\r?\n/), res = [];
    let msgid = '', msgstr = '', mode = '', ref = '';
    const flush = () => { if (msgid !== '' || msgstr !== '') res.push({ id: ref, source: msgid, target: msgstr }); msgid = ''; msgstr = ''; ref = ''; mode = ''; };
    for (const line of lines) {
      if (/^#: /.test(line)) { if (msgid || msgstr) flush(); ref = line.slice(3).trim().split(/\s+/)[0] || ''; continue; }
      if (/^msgid /.test(line)) { if (msgid || msgstr) flush(); msgid = poUnquote(line.slice(6)); mode = 'id'; continue; }
      if (/^msgstr /.test(line)) { msgstr = poUnquote(line.slice(7)); mode = 'str'; continue; }
      if (/^"/.test(line)) { const v = poUnquote(line.trim()); if (mode === 'id') msgid += v; else if (mode === 'str') msgstr += v; }
    }
    flush();
    return res.filter(x => x.source && x.target && x.target !== x.source);
  }
  /* AI 常把 JSON 包在 ```json … ``` 里 */
  function stripFence(t) {
    const m = /```(?:json|jsonl|csv|po|md|text|txt)?\s*\r?\n([\s\S]*?)\r?\n?```/i.exec(t);
    return m ? m[1].trim() : t;
  }

  F.parsePack = function (text, name) {
    const byId = new Map(), bySource = new Map();
    const ext = (name || '').toLowerCase().split('.').pop();
    let t = String(text).replace(/^\ufeff/, '').trim();
    t = stripFence(t);
    const head = t.slice(0, 600);
    let objs = [], fmt = ext || 'text';
    if (ext === 'po' || /^msgid /m.test(head)) {
      objs = parsePo(t); fmt = 'po';
    } else if (ext === 'csv' || /^["']?id["']?,/i.test(head) || /\t/.test(head.split('\n')[0]) && /source|原文|msgid/i.test(head)) {
      const sep = head.indexOf('\t') >= 0 && head.indexOf(',') < 0 ? '\t' : ',';
      const rows = csvRows(t, sep);
      if (!rows.length) throw new Error('CSV/TSV 为空');
      const h = rows[0].map(s => s.trim().toLowerCase().replace(/["']/g, ''));
      const ix = (...names) => { for (const n of names) { const i = h.indexOf(n); if (i >= 0) return i; } return -1; };
      const iId = ix('id'), iSrc = ix('source', '原文', 'msgid'), iTgt = ix('target', 'msgstr', '译文', 'translation', '翻译');
      if (iTgt < 0) throw new Error('CSV/TSV 缺少 target/译文 列');
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r]; if (row.length < 2) continue;
        put(byId, bySource, iId >= 0 ? row[iId] : '', iSrc >= 0 ? row[iSrc] : '', row[iTgt]);
      }
      fmt = sep === '\t' ? 'tsv' : 'csv';
      return finish(byId, bySource, fmt);
    } else if (ext === 'md' || /^\|\s*id\s*\|/m.test(head)) {
      for (const line of t.split(/\r?\n/)) {
        if (!/^\|/.test(line)) continue;
        const c = line.split('|').map(s => s.trim());
        if (c.length < 4 || c[1] === 'id' || /^---+$/.test(c[1])) continue;
        put(byId, bySource, c[1], (c[2] || '').replace(/<br>/g, '\n').replace(/\\\|/g, '|'), c[3]);
      }
      fmt = 'md';
      return finish(byId, bySource, fmt);
    } else if (t.startsWith('{') || t.startsWith('[')) {
      let j;
      try { j = JSON.parse(t); }
      catch (e) { j = t.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e2) { return null; } }).filter(Boolean); }
      if (Array.isArray(j)) objs = j;
      else if (j && Array.isArray(j.entries)) objs = j.entries;
      else if (j && Array.isArray(j.translations)) objs = j.translations;
      else if (j && typeof j === 'object') {
        if (takeTarget(j) !== undefined) objs = [j];
        else for (const k of Object.keys(j)) {
          const v = j[k];
          if (typeof v === 'string') put(byId, bySource, k, k, v);     // {id: 译文}
          else if (v && typeof v === 'object') put(byId, bySource, v.id || k, takeSource(v) || '', takeTarget(v));
        }
      }
      fmt = Array.isArray(j) || (j && j.entries) ? 'json' : 'map';
    } else {
      for (const line of t.split(/\r?\n/)) {
        const s = line.trim();
        if (!s || /^[#>]/.test(s)) continue;
        if (s.startsWith('{')) { try { objs.push(JSON.parse(s)); continue; } catch (e) {} }
        const m = /^([0-9a-zA-Z_-]{4,32})\s*(?:=|:|->|=>|\t)\s*(.+)$/.exec(s);
        if (m) put(byId, bySource, m[1], '', m[2].replace(/\s+#.*$/, '').trim());
      }
    }
    for (const o of objs) if (o && typeof o === 'object') put(byId, bySource, o.id || o.msgid || '', takeSource(o), takeTarget(o));
    return finish(byId, bySource, fmt);

    function finish(a, b, f) { return { byId: a, bySource: b, count: a.size || b.size, format: f }; }
  };

  /* 与翻译包对照，给出可解释的差异报告 */
  F.diff = function (pack, parsed) {
    const known = new Set(pack.entries.map(e => e.id)), src = new Map(pack.entries.map(e => [e.source, e.id]));
    const unknown = [], filled = [], same = [];
    for (const [id, t] of parsed.byId) {
      if (!known.has(id)) unknown.push(id);
      else { filled.push(id); const e = pack.entries.find(x => x.id === id); if (e && e.source === t) same.push(id); }
    }
    const bySrc = [...parsed.bySource.keys()].filter(k => src.has(k)).length;
    return { unknown, filled, same, bySourceHits: bySrc, total: pack.entries.length,
             missing: pack.entries.length - new Set([...filled, ...[...parsed.bySource.keys()].filter(k => src.has(k)).map(k => src.get(k))]).size };
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
