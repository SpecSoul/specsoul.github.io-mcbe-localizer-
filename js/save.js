/* ============================================================
 * save.js —— 系统保存层 v3（手机浏览器 / GitHub Pages 优先）
 *
 * 设计要点（针对「点下载没反应」）：
 *  1. 不依赖任何 File System Access API 才能下载。
 *     桌面支持 showSaveFilePicker 时优先弹系统另存为；
 *     手机 Chrome / Android WebView 一律走 <a download>，且在
 *     用户点击手势的【同步栈】内触发，绝不先 await 再 click。
 *  2. 每次导出都留下一个可见的下载链接（可反复点、可长按另存）。
 *  3. 保留 blob 副本，提供 复制文本 / 查看文本 两条终极兜底，
 *     哪怕系统下载被浏览器完全吞掉，内容也一定拿得到。
 *  4. 任何异常都变成可读结果，不静默抛出。
 *
 * 统一返回：{ ok, via, cancelled, path, size, warn, error, blob }
 * ============================================================ */
(function (global) {
  'use strict';
  const S = {};

  const top = (() => { try { return global.self === global.top; } catch (e) { return false; } })();
  S.env = {
    picker: typeof global.showSaveFilePicker === 'function',
    secure: !!(global.isSecureContext || (() => { try {
      const l = global.location;
      return l && (l.protocol === 'https:' || l.hostname === '127.0.0.1' || l.hostname === 'localhost');
    } catch (e) { return false; } })()),
    top,
    anchor: (() => { try { return 'download' in global.document.createElement('a'); } catch (e) { return false; } })(),
    blob: typeof global.Blob !== 'undefined' && typeof global.URL !== 'undefined' && typeof global.URL.createObjectURL === 'function'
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
  S.modeText = v => ({ picker: '系统另存为', bridge: '宿主保存桥', anchor: '系统下载管理器' })[v] || v || '-';

  function size(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }
  S.size = size;

  function typesFor(name, mime) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    return [{ description: '保存文件', accept: { [mime || 'application/octet-stream']: ['.' + ext] } }];
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (global.Blob && data instanceof global.Blob) return data;
    if (typeof data === 'string') return new global.TextEncoder().encode(data);
    return new global.TextEncoder().encode(JSON.stringify(data, null, 2));
  }
  function makeBlob(data, mime) {
    const bytes = toBytes(data);
    return (global.Blob && bytes instanceof global.Blob) ? bytes
      : new global.Blob([bytes], { type: mime || 'application/octet-stream' });
  }

  /* ---------- 可见下载链接 / blob 副本（兜底核心） ---------- */
  let lastUrl = null, lastName = null, lastBlob = null;
  S.last = () => ({ url: lastUrl, name: lastName, blob: lastBlob });
  S.manualLink = () => lastUrl ? { url: lastUrl, name: lastName } : null;

  function viaAnchor(blob, name) {
    if (!S.env.anchor || !S.env.blob) throw new Error('当前浏览器不支持文件下载');
    if (lastUrl) { try { global.URL.revokeObjectURL(lastUrl); } catch (e) {} }
    const url = global.URL.createObjectURL(blob);
    const a = global.document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    a.rel = 'noopener';
    (global.document.body || global.document.documentElement).appendChild(a);
    a.click();                       // ← 同步栈内触发，保住用户手势
    setTimeout(() => { try { a.remove(); } catch (e) {} }, 30000);
    lastUrl = url; lastName = name; lastBlob = blob;
    return { ok: true, via: 'anchor', path: '系统下载目录/' + name, size: blob.size, blob, warn: '已交给系统下载管理器' };
  }

  async function viaPicker(blob, name, mime) {
    // 必须同步调用，拿 promise 后再 await，否则丢失用户手势
    const picker = global.showSaveFilePicker({
      suggestedName: name, types: typesFor(name, mime), excludeAcceptAllOption: false
    });
    const h = await picker;
    const w = await h.createWritable();
    try { await w.write(blob); await w.close(); }
    catch (e) { try { await w.abort(); } catch (e2) {} throw e; }
    lastBlob = blob; lastName = name;
    return { ok: true, via: 'picker', path: h.name || name, size: blob.size, blob };
  }

  async function viaBridge(blob, name, mime) {
    const b = bridge(); if (!b) throw new Error('无宿主桥');
    const r = typeof b.saveFile === 'function'
      ? await b.saveFile({ name, mime, data: blob })
      : await b.writeFile(name, blob);
    if (r && r.ok === false) throw new Error(r.error || '宿主保存失败');
    lastBlob = blob; lastName = name;
    return { ok: true, via: 'bridge', path: (r && (r.path || r.name)) || name, size: blob.size, blob };
  }

  /* ---------- 统一入口：先同步触发，再异步收尾 ---------- */
  S.save = function (data, name, mime) {
    let blob;
    try { blob = makeBlob(data, mime); }
    catch (e) { return Promise.resolve({ ok: false, via: 'none', error: '数据打包失败：' + (e && e.message || e) }); }
    const errors = [];

    /* 桌面：系统另存为；同步调用保留手势 */
    if (S.env.usablePicker) {
      return viaPicker(blob, name, mime).then(r => r).catch(async e => {
        if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError'))
          return { ok: false, cancelled: true, via: 'picker', error: '已取消保存' };
        errors.push('系统另存为：' + (e && e.message || e));
        try { const r = viaAnchor(blob, name); r.warn = errors.join(' | ') + ' → 已降级为系统下载'; return r; }
        catch (e2) { return { ok: false, via: 'none', error: errors.join(' | ') + ' | 系统下载：' + e2.message }; }
      });
    }

    /* 手机 / 无 FSA：立即同步触发 <a download>，绝不 await */
    try {
      const r = viaAnchor(blob, name);
      return Promise.resolve(r);
    } catch (e) {
      errors.push('系统下载：' + e.message);
    }
    if (S.env.bridge) {
      return viaBridge(blob, name, mime).then(r => r).catch(e => ({ ok: false, via: 'none', error: errors.join(' | ') + ' | 宿主桥：' + e.message }));
    }
    return Promise.resolve({ ok: false, via: 'none', error: errors.join(' | ') || '无可用保存方式' });
  };

  /* ---------- 终极兜底：复制 / 查看内容 ---------- */
  S.asText = async function () {
    if (!lastBlob) return null;
    try { return await lastBlob.text(); } catch (e) {
      try { return await new Response(lastBlob).text(); } catch (e2) { return null; }
    }
  };
  S.copy = async function () {
    const text = await S.asText();
    if (text === null) return { ok: false, error: '没有可复制的内容' };
    try {
      if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
        await global.navigator.clipboard.writeText(text);
        return { ok: true, via: 'clipboard', size: text.length };
      }
      throw new Error('no clipboard api');
    } catch (e) {
      try {
        const ta = global.document.createElement('textarea');
        ta.value = text; ta.readOnly = true;
        ta.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:60%;z-index:2147483647;opacity:1;';
        global.document.body.appendChild(ta);
        ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
        const ok = global.document.execCommand('copy');
        if (!ok) throw new Error('execCommand 失败');
        return { ok: true, via: 'select', size: text.length, textarea: ta };
      } catch (e2) { return { ok: false, error: '复制失败，请用「查看内容」手动全选', text }; }
    }
  };

  global.Save = S;
})(typeof globalThis !== 'undefined' ? globalThis : this);
