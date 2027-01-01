/* MCBE 存档汉化器 · 界面与流程编排 (v2)
   本地状态机 / 诊断日志 / 分页预览 / 差异报告 / 光晕跟随 / 快捷键 / 设置记忆 */
(function () {
  'use strict';
  const { util: U, nbt: N, leveldb: L, world: W, formats: F } = MCBE;
  const $ = id => document.getElementById(id);
  const state = { files: [], db: null, ex: null, stats: null, parsed: null, worldName: 'world', page: 1, lastWal: null };
  const PAGE = 60;

  /* ---------- 基础 UI ---------- */
  function say(el, msg, cls) { el.textContent = msg; el.className = 'status' + (cls ? ' ' + cls : ''); }
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._timer); t._timer = setTimeout(() => t.classList.remove('show'), 2600);
  }
  function busy(on) { $('progress').classList.toggle('on', !!on); }
  /* 不用 disabled 属性：禁用时点击也要有明确提示，杜绝「点了完全没反应」 */
  function setEnabled(btn, on) {
    if (btn.hasAttribute('disabled')) btn.removeAttribute('disabled'); // 防旧模板残留吞掉点击
    btn.classList.toggle('off', !on); btn.setAttribute('aria-disabled', String(!on));
  }
  const ready = btn => !btn.classList.contains('off');
  function guarded(btn, why, fn) {
    btn.addEventListener('click', () => { if (!ready(btn)) { toast(why); return; } try { fn(); } catch (e) {
      say($('st1'), '操作失败：' + e.message, 'err'); con('ERROR ' + e.message); toast('操作失败，看状态栏');
    } });
  }
  function con(msg) {
    const c = $('console'); const d = new Date();
    const ts = [d.getHours(), d.getMinutes(), d.getSeconds()].map(x => String(x).padStart(2, '0')).join(':');
    c.textContent += `[${ts}] ${msg}\n`; c.scrollTop = c.scrollHeight;
  }
  const escRead = f => f.arrayBuffer().then(b => new Uint8Array(b));
  const cleanName = s => (s || 'world').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || 'world';
  const hi = (s, q) => {
    if (!q) return document.createTextNode(s);
    const frag = document.createDocumentFragment(); const lower = s.toLowerCase(), ql = q.toLowerCase();
    let p = 0, i;
    while ((i = lower.indexOf(ql, p)) >= 0) {
      if (i > p) frag.append(document.createTextNode(s.slice(p, i)));
      const m = document.createElement('mark'); m.textContent = s.slice(i, i + q.length); frag.append(m);
      p = i + q.length;
    }
    frag.append(document.createTextNode(s.slice(p)));
    return frag;
  };

  /* 设置记忆 */
  try {
    const s = JSON.parse(localStorage.getItem('mcbe-localizer-settings') || '{}');
    if (s.fmt) $('fmt').value = s.fmt;
    if (typeof s.aggressive === 'boolean') $('aggressive').checked = s.aggressive;
    if (typeof s.dedup === 'boolean') $('dedup').checked = s.dedup;
  } catch (e) {}
  function saveSettings() {
    try { localStorage.setItem('mcbe-localizer-settings', JSON.stringify({
      fmt: $('fmt').value, aggressive: $('aggressive').checked, dedup: $('dedup').checked })); } catch (e) {}
  }
  ['fmt','dedup','aggressive'].forEach(id => $(id).addEventListener('change', saveSettings));

  /* 液态玻璃：指针跟随高光（仅精确指针设备，rAF 节流） */
  if (matchMedia('(hover:hover) and (pointer:fine)').matches) {
    let queued = false;
    document.addEventListener('pointermove', e => {
      if (queued) return; queued = true;
      requestAnimationFrame(() => {
        const card = e.target.closest && e.target.closest('.glass');
        if (card) {
          const r = card.getBoundingClientRect();
          card.style.setProperty('--mx', ((e.clientX - r.left) / r.width * 100).toFixed(1) + '%');
          card.style.setProperty('--my', ((e.clientY - r.top) / r.height * 100).toFixed(1) + '%');
        }
        queued = false;
      });
    }, { passive: true });
  }

  /* ---------- 文件规范化 ---------- */
  function normalize(files, hint) {
    let arr = files.filter(f => f.name && !f.name.endsWith('/') && f.data);
    let strip = 0, worldName = hint || 'world';
    if (!arr.some(f => f.name === 'level.dat')) {
      const first = arr[0].name.split('/')[0];
      if (arr.every(f => f.name.startsWith(first + '/')) &&
          (arr.some(f => f.name === first + '/level.dat') || arr.some(f => f.name.startsWith(first + '/db/')))) {
        strip = first.length + 1; worldName = first;
      }
    }
    if (strip) arr = arr.map(f => ({ name: f.name.slice(strip), data: f.data }));
    for (const f of arr) if (f.name === 'levelname.txt') {
      try { worldName = U.fromUtf8(f.data).split('\n')[0].trim() || worldName; } catch (e) {}
    }
    return { files: arr, worldName: cleanName(worldName) };
  }
  async function fromDrop(dt) {
    const entries = [...(dt.items || [])].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const out = [];
    async function walk(e, prefix) {
      if (e.isFile) { const f = await new Promise(r => e.file(r)); out.push({ name: prefix + f.name, data: await escRead(f) }); }
      else if (e.isDirectory) {
        const rd = e.createReader(); let batch;
        do { batch = await new Promise(r => rd.readEntries(r)); for (const c of batch) await walk(c, prefix + e.name + '/'); } while (batch.length);
      }
    }
    if (entries.length) { for (const e of entries) await walk(e, ''); return { files: out, hint: entries[0].isDirectory ? entries[0].name : '' }; }
    const fl = [...(dt.files || [])];
    return { files: await Promise.all(fl.map(async f => ({ name: f.webkitRelativePath || f.name, data: await escRead(f) }))), hint: '' };
  }
  const dbFiles = () => state.files.filter(f => /^db\//.test(f.name)).map(f => ({ name: f.name.slice(3), data: f.data }));

  /* ---------- 载入 ---------- */
  async function load(files, hint) {
    busy(true);
    await new Promise(r => setTimeout(r, 20)); // 让进度条先绘制
    try {
      const norm = normalize(files, hint);
      const normDb = norm.files.filter(f => /^db\//.test(f.name)).map(f => ({ name: f.name.slice(3), data: f.data }));
      if (!normDb.length) throw new Error('没找到 db/ 目录：请选择世界文件夹或合法的 .mcworld / .zip');
      const db = L.open(normDb);
      if (!db.kv.size) {
        document.querySelector('.diag').open = true;
        con(`db/ 文件清单：${normDb.length} 个；表 ${db.tables}，日志 ${db.logs}（主重放 ${db.activeLogs}）`);
        for (const e of db.tableErrors) con('表读取失败：' + e);
        for (const e of db.logErrors) con('日志警告：' + e);
        for (const e of db.manifestErrors) con('MANIFEST 警告：' + e);
        for (const e of (db.crcWarnings || []).slice(0, 5)) con('CRC 提示：' + e);
        const first = db.tableErrors[0] || db.logErrors[0] || db.manifestErrors[0];
        throw new Error('db/ 里没解析出任何键值' + (first ? '：' + first : '，请确认选择的是世界文件夹或合法 .mcworld'));
      }
      const ex = W.extract(db, { aggressive: $('aggressive').checked });
      Object.assign(state, { files: norm.files, db, ex, stats: W.stats(ex, db, norm.files), worldName: norm.worldName, page: 1, lastWal: null });
      const s = state.stats;
      say($('st1'), `已载入「${state.worldName}」 · ${state.files.length} 个文件`, 'ok');
      const cells = [
        [s.records, 'LevelDB 记录'], [s.nbtRecords, 'NBT 记录'], [s.texts, '可翻文本'],
        [s.tables, '表文件'], [s.logs, '日志文件'], [s.levelVersion === null ? '?' : s.levelVersion, '存档格式版本']
      ];
      $('stats').innerHTML = '';
      for (const [v, l] of cells) {
        const d = document.createElement('div'), b = document.createElement('b'), sm = document.createElement('small');
        b.textContent = v; sm.textContent = l; d.append(b, sm); $('stats').append(d);
      }
      $('kinds').innerHTML = '';
      for (const [k, v] of Object.entries(s.kinds).sort((a, b) => b[1] - a[1])) {
        const sp = document.createElement('span'); sp.textContent = `${k} ${v}`; $('kinds').append(sp);
      }
      for (const [k, v] of Object.entries(s.dims || {})) {
        const sp = document.createElement('span'); sp.textContent = `${k} ${v} 条`; sp.style.color = '#b8e8d0'; $('kinds').append(sp);
      }
      const kf = $('kindFilter'); kf.innerHTML = '<option value="">全部类别</option>';
      for (const k of Object.keys(s.kinds).sort()) { const o = document.createElement('option'); o.value = k; o.textContent = k; kf.append(o); }
      setEnabled($('btnExport'), true);
      const canBuild = !!state.db && (!!state.parsed || $('selftest').checked);
      setEnabled($('btnBuild'), canBuild);
      setEnabled($('btnLog'), canBuild);
      renderPreview();
      con(`载入完成：${s.records} 条记录（表内 ${s.tableEntries} 条目），${s.nbtRecords} 条 NBT，${s.texts} 处文本`);
      for (const e of s.tableErrors) con('表文件跳过：' + e);
      for (const e of s.logErrors) con('日志警告：' + e);
      for (const e of s.manifestErrors) con('MANIFEST 警告：' + e);
      for (const e of s.decodeErrors) con('解码跳过：' + e);
      for (const e of (s.crcWarnings || []).slice(0, 10)) con('CRC 提示：' + e);
      const diagEl = document.querySelector('.diag');
      if (!s.texts) {
        diagEl.open = true;
        const rows = W.inspect(db, 25);
        con(`无文本诊断：NBT 记录 ${s.nbtRecords}，字符串标签 ${s.stringTags}，JSON 文本 ${s.jsonStrings}，被过滤 ${s.rejected}`);
        con(`键类别：${JSON.stringify(s.categories)}`);
        for (const r of rows) con(`  ${r.keyHex.slice(0, 40)} | ${r.desc} | 值 ${r.valueLen}B | 头 ${r.head} | 根 ${r.roots}${r.error ? ' | ' + r.error : ''}`);
        const why = s.records === 0 ? 'LevelDB 键值全部为空' :
                    s.nbtRecords === 0 ? '没有记录被识别为 NBT（检查表/日志是否读取成功）' :
                    s.stringTags === 0 ? 'NBT 里没有字符串标签' : '字符串都被白名单/排除规则过滤';
        say($('st1'), `载入成功但抓到 0 处文本 · ${why} · 已展开诊断日志`, 'err');
        toast('未抓到文本，已展开诊断');
      } else {
        if (s.tableErrors.length || s.logErrors.length || s.manifestErrors.length || s.crcWarnings.length) diagEl.open = true;
        toast('存档解析完成');
      }
    } catch (e) { say($('st1'), '载入失败：' + e.message, 'err'); con('ERROR ' + e.message); toast('载入失败'); }
    finally { busy(false); }
  }

  /* ---------- 预览 ---------- */
  function renderPreview(append) {
    const box = $('preview'); if (!append) box.innerHTML = '';
    if (!state.ex) return;
    const q = $('filter').value.trim().toLowerCase(), kind = $('kindFilter').value;
    const list = state.ex.entries.filter(e => (!q || e.source.toLowerCase().includes(q) || e.context.toLowerCase().includes(q)) && (!kind || e.kind === kind));
    const end = Math.min(state.page * PAGE, list.length);
    box.querySelector('.empty')?.remove();
    for (const e of list.slice(0, end).slice(append ? (state.page - 1) * PAGE : 0)) {
      const it = document.createElement('div'); it.className = 'it';
      const src = document.createElement('div'); src.className = 'src'; src.append(hi(e.source, $('filter').value.trim()));
      const ctx = document.createElement('div'); ctx.className = 'ctx';
      const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = e.kind;
      ctx.append(tag, document.createTextNode(e.context)); it.append(src, ctx); box.append(it);
    }
    if (!list.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = '没有匹配的条目'; box.append(d); return; }
    const foot = document.createElement('div'); foot.className = 'empty';
    foot.textContent = `显示 ${end} / ${list.length} 条` + (end < list.length ? ' · 点击加载更多' : '');
    if (end < list.length) { foot.style.cursor = 'pointer'; foot.onclick = () => { state.page++; renderPreview(true); }; }
    box.append(foot);
  }

  /* ---------- 事件：载入 ---------- */
  $('dirInput').addEventListener('change', async e => {
    const fl = [...e.target.files]; if (!fl.length) return;
    const hint = fl[0].webkitRelativePath ? fl[0].webkitRelativePath.split('/')[0] : '';
    load(await Promise.all(fl.map(async f => ({ name: f.webkitRelativePath || f.name, data: await escRead(f) }))), hint);
  });
  $('zipInput').addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const z = U.zipRead(await escRead(f));
      if (z.skipped && z.skipped.length) { for (const s of z.skipped) con('压缩包跳过（不支持的压缩方式）：' + s); document.querySelector('.diag').open = true; }
      load(z, f.name.replace(/\.(mcworld|zip|mcpack)$/i, ''));
    } catch (err) { say($('st1'), '压缩包读取失败：' + err.message, 'err'); }
  });
  const drop = $('drop');
  ['dragenter','dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('hot'); }));
  ['dragleave','drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('hot'); }));
  async function handleDrop(e) {
    const r = await fromDrop(e.dataTransfer);
    const z = r.files.find(f => /\.(mcworld|zip)$/i.test(f.name));
    if (z && r.files.length <= 2) {
      try {
        const zf = U.zipRead(z.data);
        if (zf.skipped && zf.skipped.length) { for (const s of zf.skipped) con('压缩包跳过：' + s); document.querySelector('.diag').open = true; }
        load(zf, z.name.replace(/\.(mcworld|zip)$/i, '')); return;
      } catch (err) {}
    }
    load(r.files, r.hint);
  }
  drop.addEventListener('drop', handleDrop);
  drop.addEventListener('click', () => $('dirInput').click());
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('dirInput').click(); } });
  $('aggressive').addEventListener('change', () => { if (state.files.length) load(state.files, state.worldName); });
  $('dedup').addEventListener('change', saveSettings);
  $('filter').addEventListener('input', () => { state.page = 1; renderPreview(); });
  $('kindFilter').addEventListener('change', () => { state.page = 1; renderPreview(); });

  /* ---------- 事件：导出 ---------- */
  /* ---------- 系统保存统一交付 ---------- */
  function diagText() {
    const l = state.lastWal; if (!l) return '';
    return `补丁 ${l.puts.length} 条 · 写入 ${l.applied} 处 · 校验 ${l.hit}/${l.total}`;
  }
  /* 导出结果面板：无论下载是否被系统吞掉，这里永远给出可点的产物 */
  function showResult(sv, label) {
    const p = $('dlPanel'); if (!p) return;
    const m = (Save.last && Save.last()) || {};
    $('dlTitle').textContent = label + ' · ' + (m.name || 'export');
    $('dlMeta').textContent = Save.size(sv.size || 0) + ' · 经' + Save.modeText(sv.via)
      + (sv.warn ? ' · ' + sv.warn : '') + (m.url ? ' · 下面的链接可反复点' : '');
    const a = $('dlAgain');
    if (m.url) { a.href = m.url; a.download = m.name || 'export'; a.style.display = ''; }
    else a.style.display = 'none';
    const old = $('fallbackLink');
    if (old && m.url) { old.href = m.url; old.download = m.name || 'export'; old.style.display = ''; }
    else if (old) old.style.display = 'none';
    $('dlText').style.display = 'none';
    p.style.display = '';
    try { p.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
  }
  async function deliver(data, name, mime, statusEl, label, extra) {
    const sv = await Save.save(data, name, mime);
    if (sv.cancelled) { say(statusEl, label + '：已取消', 'err'); con(label + '：用户取消保存'); toast('已取消保存'); return; }
    if (!sv.ok) {
      say(statusEl, label + '失败：' + (sv.error || '未知原因'), 'err');
      con('ERROR ' + label + '：' + (sv.error || '未知原因')); toast(label + '失败，请看导出结果卡片');
      showResult(sv, label + '（下载失败，可复制内容）'); return;
    }
    say(statusEl, (extra ? extra + ' · ' : '') + label + ' → ' + sv.path + ' · ' + Save.size(sv.size) + ' · 经' + Save.modeText(sv.via) + (sv.warn ? '（' + sv.warn + '）' : ''), 'ok');
    con(label + ' → ' + sv.path + '（' + sv.via + '）' + (sv.warn ? ' · ' + sv.warn : ''));
    con('保存方式：' + Save.modeLabel() + ' · picker=' + Save.env.usablePicker + ' · secure=' + Save.env.secure);
    toast(sv.via === 'anchor' ? label + '已触发系统下载；没弹窗就用下面「导出结果」里的链接' : label + '已保存');
    showResult(sv, label);
  }

  guarded($('btnExport'), '请先载入存档，再来导出翻译包', () => {
    if (!state.ex) { toast('存档数据还没准备好'); return; }
    const pack = F.makePack(state.ex, state.stats, $('dedup').checked);
    const r = F.exportPack(pack, $('fmt').value);
    const name = `${state.worldName}_翻译包.${r.ext}`;
    con(`导出 ${r.ext.toUpperCase()}：${pack.entries.length} 条，覆盖原文 ${state.stats.texts} 处`);
    deliver(r.data, name, r.mime, $('st1'), '翻译包', `已导出 ${pack.entries.length} 条（去重后）`)
      .catch(e => { say($('st1'), '导出失败：' + e.message, 'err'); con('ERROR 导出：' + e.message); });
  });

  /* 导出结果面板：复制 / 查看内容，终极兜底 */
  $('dlCopy').addEventListener('click', async () => {
    const r = await Save.copy();
    if (r.ok) toast(r.via === 'select' ? '已显示文本框，请长按全选复制' : '内容已复制到剪贴板');
    else {
      const t = await Save.asText();
      const ta = $('dlText'); ta.value = t || r.error || ''; ta.style.display = '';
      toast('复制失败，已显示内容，请长按全选');
    }
    con('导出结果：复制内容 ' + (r.ok ? r.via : '失败'));
  });
  $('dlView').addEventListener('click', async () => {
    const t = await Save.asText();
    const ta = $('dlText'); ta.value = t || '暂无内容'; ta.style.display = '';
    ta.focus(); ta.select(); toast('内容已显示，长按可全选复制');
  });
  async function copyPrompt() {
    try { await navigator.clipboard.writeText(F.PROMPT); }
    catch (e) { const ta = document.createElement('textarea'); ta.value = F.PROMPT; document.body.append(ta); ta.select(); try { document.execCommand('copy'); } catch (e2) {} ta.remove(); }
    toast('AI 提示词已复制'); con('AI 提示词已复制');
  }
  $('btnPrompt').addEventListener('click', copyPrompt);

  /* ---------- 事件：导入译文 ---------- */
  $('transInput').addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const p = F.parsePack(await f.text(), f.name); state.parsed = p;
      const pack = state.ex ? F.makePack(state.ex, state.stats, $('dedup').checked) : null;
      let extra = '';
      if (pack) { const d = F.diff(pack, p); extra = ` · 匹配 ${d.total - d.missing}/${d.total}${d.unknown.length ? ' · 未知 id ' + d.unknown.length : ''}${d.same.length ? ' · 与原文相同 ' + d.same.length : ''}`; }
      say($('st3'), `译文包已解析：${p.count} 条（${p.format}）${extra}`, p.count ? 'ok' : 'err');
      con(`译文包：${p.count} 条，byId ${p.byId.size}，bySource ${p.bySource.size}${pack ? ' · ' + extra : ''}`);
      if (!p.count) say($('st3'), '没读到译文：AI 需把结果填进 target / msgstr / 译文列，并保持 id 不变', 'err');
      setEnabled($('btnBuild'), !!state.db); setEnabled($('btnLog'), !!state.db);
    } catch (err) { say($('st3'), '译文包解析失败：' + err.message, 'err'); }
  });
  $('selftest').addEventListener('change', () => {
    $('btnBuild').disabled = !state.db; $('btnLog').disabled = !state.db;
  });

  /* ---------- 回写 ---------- */
  function buildWal() {
    if (!state.db) throw new Error('请先载入原存档');
    let byId, bySource;
    if ($('selftest').checked) { byId = new Map(state.ex.entries.map(e => [e.id, e.source])); bySource = new Map(); }
    else {
      if (!state.parsed) throw new Error('请先导入 AI 回传的译文包');
      byId = state.parsed.byId; bySource = state.parsed.bySource;
    }
    const res = W.patch(state.db, state.ex, byId, bySource);
    if (!res.puts.length) throw new Error('没有任何文本被改动：检查译文包 id 是否与翻译包一致');
    const expected = new Map();
    for (const e of state.ex.entries) {
      const t = byId.get(e.id) !== undefined ? byId.get(e.id) : bySource.get(e.source);
      expected.set(e.id, t === undefined ? e.source : t);
    }
    const v = W.verify(dbFiles(), res, expected, { aggressive: $('aggressive').checked });
    state.lastWal = { ...res, hit: v.hit, total: v.total, mismatches: v.mismatches };
    const diag = [
      `补丁 ${res.logName}：重放后 ${res.puts.length} 条键值被覆盖，${res.applied} 处文本写入`,
      `roundtrip ${res.roundtrip.checked - res.roundtrip.failed}/${res.roundtrip.checked} · 重放校验 ${v.hit}/${v.total}`
    ].join(' · ');
    say($('st4'), diag + (v.mismatches.length ? ' · 首次不符：' + v.mismatches[0] : ''), v.hit === v.total && !res.roundtrip.failed ? 'ok' : 'err');
    con(`WAL ${res.logName}：${res.puts.length} puts，seq ${res.seq}`);
    for (const f of res.failures.slice(0, 10)) con('回写警告：' + f);
    return state.lastWal;
  }
  guarded($('btnLog'), '请先载入原存档并导入译文', () => {
    const r = buildWal();
    deliver(r.data, r.logName, 'application/octet-stream', $('st4'), '.log 补丁', diagText())
      .catch(e => { say($('st4'), '生成失败：' + e.message, 'err'); });
  });
  guarded($('btnBuild'), '请先载入原存档并导入译文', () => {
    const r = buildWal();
    const files = state.files.filter(f => f.name !== 'db/' + r.logName);
    files.push({ name: 'db/' + r.logName, data: r.data });
    con(`已打包 ${files.length} 个文件 → ${state.worldName}_汉化版.mcworld`);
    deliver(U.zipWrite(files), `${state.worldName}_汉化版.mcworld`, 'application/zip', $('st4'), '汉化存档', diagText())
      .catch(e => { say($('st4'), '生成失败：' + e.message, 'err'); con('ERROR ' + e.message); });
  });

  /* 快捷键 */
  document.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key === 'o') { e.preventDefault(); $('dirInput').click(); }
    else if (e.key === 's') { e.preventDefault(); $('btnExport').click(); }
    else if (e.key === 'k') { e.preventDefault(); $('filter').focus(); }
  });
  window.addEventListener('error', e => con('JS ERROR ' + e.message));
  con('就绪 · 双击 index.html 即可离线使用 · ⌘/Ctrl+O 载入 · ⌘/Ctrl+S 导出');
})();
