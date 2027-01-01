/* ============================================================
 * save.js —— 系统保存层（彻底替换 MT 适配版）
 *
 * 唯一主路径：系统级「另存为」对话框 showSaveFilePicker
 *   - 在按钮点击的用户手势内立即调用（不先 await 任何东西）
 *   - 用户自选目录、自选文件名，写完直接落盘
 * 降级链（只在主路径不可用/失败时）：
 *   宿主保存桥 → 浏览器 Blob 下载（系统下载管理器）→ 可见下载链接
 *
 * 统一返回：{ ok, via, cancelled, path, size, warn, error }
 * ============================================================ */
(function (global) {
  'use strict';
  const S = {};

  /* ---------- 能力探测 ---------- */
  const top = (() => { try { return global.self === global.top; } catch (e) { return false; } })();
  S.env = {
    picker: typeof global.showSaveFilePicker === 'function',
    secure: !!(global.isSecureContext || (() => { try { const l = global.location; return l && (l.protocol === 'https:' || l.hostname === '127.0.0.1' || l.hostname === 'localhost'); } catch (e) { return false; } })()),
    top: top,
    anchor: (() => { try { return 'download' in global.document.createElement('a'); } catch (e) { return false; } })(),
    blob: typeof global.Blob !== 'undefined' && typeof global.URL.createObjectURL === 'function'
  };
  S.env.usablePicker = S.env.picker && S.env.secure && top;
  function bridge() {
    try {
      const b = global.MCBEBridge || global.NativeBridge || global.__hostBridge;
      if (b && (typeof b.saveFile === 'function' || typeof b.writeFile === 'function')) return b;
    } catch (e) {}
    return null;
  }
  S.env.bridge = !!bridge();
  S.modeLabel = () => S.env.usablePicker ? '系统另存为对话框' : (S.env.bridge ? '宿主保存桥' : '系统下载管理器');

  function size(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  S.size = size;

  /* ---------- MIME → 另存为类型 ---------- */
  function typesFor(name, mime) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const m = mime || 'application/octet-stream';
    return [{ description: '保存文件', accept: { [m]: ['.' + ext] } }];
  }

  /* ---------- 数据归一化 ---------- */
  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (global.Blob && data instanceof global.Blob) return data;
    if (typeof data === 'string') return new global.TextEncoder().encode(data);
    return new global.TextEncoder().encode(JSON.stringify(data, null, 2));
  }

  /* ---------- 1. 系统另存为（主路径） ---------- */
  async function viaPicker(blob, name, mime) {
    // 关键：这一行必须同步执行，保住用户手势上下文
    const picker = global.showSaveFilePicker({
      suggestedName: name,
      types: typesFor(name, mime),
      excludeAcceptAllOption: false
    });
    const h = await picker;
    const w = await h.createWritable();
    try { await w.write(blob); await w.close(); }
    catch (e) { try { await w.abort(); } catch (e2) {} throw e; }
    return { ok: true, via: 'picker', path: h.name || name, size: blob.size };
  }

  /* ---------- 2. 宿主桥 ---------- */
  async function viaBridge(blob, name, mime) {
    const b = bridge(); if (!b) throw new Error('无宿主桥');
    const r = typeof b.saveFile === 'function'
      ? await b.saveFile({ name, mime, data: blob })
      : await b.writeFile(name, blob);
    if (r && r.ok === false) throw new Error(r.error || '宿主保存失败');
    return { ok: true, via: 'bridge', path: (r && (r.path || r.name)) || name, size: blob.size };
  }

  /* ---------- 3. 浏览器 Blob 下载（系统下载管理器） ---------- */
  let lastAnchorUrl = null, lastAnchorName = null;
  function viaAnchor(blob, name) {
    if (!S.env.anchor || !S.env.blob) throw new Error('当前环境不支持下载');
    if (lastAnchorUrl) { try { global.URL.revokeObjectURL(lastAnchorUrl); } catch (e) {} }
    const url = global.URL.createObjectURL(blob);
    const a = global.document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    global.document.body.appendChild(a);
    a.click();
    lastAnchorUrl = url; lastAnchorName = name;
    setTimeout(() => { try { a.remove(); } catch (e) {} }, 60000);
    return { ok: true, via: 'anchor', path: '系统下载目录/' + name, size: blob.size, warn: '已交给系统下载管理器' };
  }
  // 可见下载链接：自动触发被吞时，用户点这个必定触发系统下载
  S.manualLink = () => lastAnchorUrl ? { url: lastAnchorUrl, name: lastAnchorName } : null;

  /* ---------- 统一入口 ---------- */
  S.save = async function (data, name, mime) {
    const bytes = toBytes(data);
    const blob = (global.Blob && bytes instanceof global.Blob) ? bytes : new global.Blob([bytes], { type: mime || 'application/octet-stream' });
    const errors = [];

    if (S.env.usablePicker) {
      try { return await viaPicker(blob, name, mime); }
      catch (e) {
        if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) {
          return { ok: false, cancelled: true, via: 'picker', error: '已取消保存' };
        }
        errors.push('系统另存为：' + (e && e.message || e));
      }
    }
    if (S.env.bridge) {
      try { return await viaBridge(blob, name, mime); }
      catch (e) { errors.push('宿主桥：' + (e && e.message || e)); }
    }
    try { const r = viaAnchor(blob, name); if (errors.length) r.warn = errors.join(' | ') + ' → 已降级为系统下载'; return r; }
    catch (e) { errors.push('系统下载：' + (e && e.message || e)); }
    return { ok: false, via: 'none', error: errors.join(' | ') || '无可用保存方式' };
  };

  S.modeText = v => ({ picker: '系统另存为', bridge: '宿主保存桥', anchor: '系统下载管理器' })[v] || v || '-';

  global.Save = S;
})(typeof globalThis !== 'undefined' ? globalThis : this);
