/* WorkBuddy 多桥顶部标签栏（本地定制，不依赖 React 构建）
 * 样式基准：上游 #badge「桥运行中」胶囊（h-28 / px-2.5 / 11.5px / --ok-*）
 * 布局：保留上游 #badge 原样，其后依次为「桥1 运行中」「桥2 运行中」…，
 *       末尾是灰色「＋ 添加桥」「－ 删除桥」「绑定账号」按钮；全部挂在上游顶栏容器，绝不进入语言切换容器。
 * 账号连接：新桥默认隔离干净，提供两条自助路径——桥内设备码登录（新账号/国际版，推荐）
 *       或绑定本机桌面端已登录的登录文件（自动发现 + 手动路径），均只影响当前桥。
 */
(function () {
  'use strict';
  var KEY = 'wb.bridge.active';
  var activeId = Number(localStorage.getItem(KEY)) || 1;
  var instances = [];
  var box = null;
  var syncing = false;
  var lastSig = '';

  function api(url, method, body) {
    var headers = { 'x-workbuddy-panel': '1', 'X-WB-Bridge-Id': String(activeId) };
    if (body) headers['content-type'] = 'application/json';
    return window.fetch(url, {
      method: method || 'GET',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    }).then(function (r) { return r.json().catch(function () { return {}; }); });
  }

  /* 让控制台页面现有的全部 API 调用自动指向当前选中的桥 */
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : ((input && input.url) || '');
    if (url.charAt(0) === '/' && url.indexOf('/api/') === 0) {
      init = init || {};
      var h = {};
      if (init.headers && typeof init.headers.forEach === 'function') {
        init.headers.forEach(function (v, k) { h[k] = v; });
      } else if (init.headers && typeof init.headers === 'object') {
        Object.keys(init.headers).forEach(function (k) { h[k] = init.headers[k]; });
      }
      h['X-WB-Bridge-Id'] = String(activeId);
      return origFetch.call(this, input, Object.assign({}, init, { headers: h }));
    }
    return origFetch.apply(this, arguments);
  };

  /* 基础胶囊沿用上游 #badge（ok / warn / fail 三态）；选中态加深底色与边框以示区分 */
  function pillCss(tone, active) {
    var v = tone === 'ok' ? 'ok' : (tone === 'warn' ? 'warn' : 'fail');
    var dot = 'var(--' + v + '-dot)';
    return [
      'display:inline-flex','align-items:center','gap:6px','height:28px','padding:0 10px',
      'border-radius:999px','font-size:11.5px','font-weight:' + (active ? '700' : '600'),'line-height:1',
      'white-space:nowrap','cursor:pointer','font-family:inherit',
      'background:' + (active ? 'color-mix(in srgb, ' + dot + ' 26%, transparent)' : 'var(--' + v + '-soft)'),
      'color:var(--' + v + ')',
      'border:1px solid ' + (active ? 'color-mix(in srgb, ' + dot + ' 68%, transparent)' : 'var(--' + v + '-border)'),
      active ? 'box-shadow:inset 0 0 0 1px color-mix(in srgb, ' + dot + ' 22%, transparent), 0 1px 6px rgba(0,0,0,.18)' : '',
      active ? 'filter:saturate(1.12)' : '',
    ].join(';');
  }

  /* 灰色功能按钮：与胶囊同尺寸同圆角，仅文字 */
  function grayCss() {
    return [
      'display:inline-flex','align-items:center','justify-content:center','height:28px','padding:0 10px',
      'border-radius:999px','font-size:11.5px','font-weight:600','line-height:1',
      'white-space:nowrap','cursor:pointer','font-family:inherit',
      'background:var(--surface-hover)','color:var(--muted)','border:1px solid var(--border)',
    ].join(';');
  }

  function dotSpan(tone, active) {
    var v = tone === 'ok' ? 'ok' : (tone === 'warn' ? 'warn' : 'fail');
    var dot = document.createElement('span');
    dot.style.cssText = 'width:6px;height:6px;border-radius:50%;display:inline-block;flex:none;background:var(--' + v + '-dot)' +
      (active ? ';box-shadow:0 0 0 2px color-mix(in srgb, var(--' + v + '-dot) 28%, transparent)' : '');
    return dot;
  }

  function doAdd(el) {
    if (syncing) return;
    syncing = true;
    var old = el.textContent;
    el.textContent = '添加中…';
    el.disabled = true;
    api('/api/bridges', 'POST', { action: 'add' }).then(function (r) {
      if (r && r.ok && r.id) {
        activeId = r.id;
        localStorage.setItem(KEY, String(activeId));
        window.location.reload();
      } else {
        alert('添加桥失败：' + ((r && r.error) || '未知错误'));
        syncing = false;
        el.disabled = false;
        el.textContent = old;
      }
    }).catch(function (e) {
      alert('添加桥失败：' + String(e && e.message || e));
      syncing = false;
      el.disabled = false;
      el.textContent = old;
    });
  }

  function doRemove(el) {
    if (syncing) return;
    var inst = instances.find(function (x) { return x.id === activeId; });
    if (!inst) return;
    if (instances.length <= 1 || activeId === 1) return;
    if (!window.confirm('确定删除桥' + inst.id + '（端口 ' + inst.port + '）吗？该桥实例与端口将被移除。')) return;
    syncing = true;
    var old = el.textContent;
    el.textContent = '删除中…';
    el.disabled = true;
    api('/api/bridges', 'POST', { action: 'remove', id: inst.id }).then(function (r) {
      if (r && r.ok) {
        activeId = r.activeId || instances.find(function (x) { return x.id !== inst.id; }).id;
        localStorage.setItem(KEY, String(activeId));
        window.location.reload();
      } else {
        alert('删除桥失败：' + ((r && r.error) || '未知错误'));
        syncing = false;
        el.disabled = false;
        el.textContent = old;
      }
    }).catch(function (e) {
      alert('删除桥失败：' + String(e && e.message || e));
      syncing = false;
      el.disabled = false;
      el.textContent = old;
    });
  }

  function addButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-add';
    el.title = '新增一个桥实例与端口';
    el.style.cssText = grayCss();
    el.textContent = '＋ 添加桥';
    el.onclick = function () { doAdd(el); };
    return el;
  }

  function removeButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-remove';
    el.title = activeId === 1 ? '桥1 是控制台默认实例，不能删除' : '删除当前选中的额外桥实例';
    el.style.cssText = grayCss();
    if (instances.length <= 1 || activeId === 1) {
      el.disabled = true;
      el.style.opacity = '0.45';
      el.style.cursor = 'not-allowed';
    }
    el.textContent = '－ 删除桥';
    el.onclick = function () { doRemove(el); };
    return el;
  }

  /* 各桥状态胶囊：与上游 #badge 同源语义（异常优先于「运行中」，不把端口占用当健康） */
  function bridgeState(inst) {
    var err = inst.error || (inst.health && inst.health.error) || '';
    if (err) return { tone: 'fail', text: '异常', title: String(err) };
    if (inst.ok) return { tone: 'ok', text: '运行中', title: '桥 :' + inst.port + ' 健康检查正常' };
    if (inst.running) return { tone: 'warn', text: '异常', title: '桥 :' + inst.port + ' 有响应但健康检查未通过' };
    return { tone: 'fail', text: '已停止', title: '桥 :' + inst.port + ' 未运行' };
  }

  function pill(inst) {
    var st = bridgeState(inst);
    var active = inst.id === activeId;
    var el = document.createElement('button');
    el.type = 'button';
    el.title = st.title;
    el.style.cssText = pillCss(st.tone, active);
    el.appendChild(dotSpan(st.tone, active));
    el.appendChild(document.createTextNode('桥' + inst.id + ' ' + st.text));
    el.onclick = function () {
      activeId = inst.id;
      localStorage.setItem(KEY, String(activeId));
      api('/api/bridges', 'POST', { action: 'select', id: activeId }).then(function () {
        window.location.reload();
      });
    };
    return el;
  }

  /* 灰色功能按钮：给当前桥登录新账号或绑定本机桌面端账号 */
  function accountButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-account';
    el.title = activeId === 1
      ? '桥1 请在账号页切换/登录账号；绑定账号用于额外桥实例'
      : '给当前额外桥登录新账号或绑定本机桌面端账号（不影响其它桥）';
    el.style.cssText = grayCss();
    if (activeId === 1) {
      el.disabled = true;
      el.style.opacity = '0.45';
      el.style.cursor = 'not-allowed';
    }
    el.textContent = '绑定账号';
    el.onclick = function () { if (activeId !== 1) openAccountModal(); };
    return el;
  }

  var modalEl = null;
  function closeAccountModal() {
    if (modalEl && modalEl.parentNode) modalEl.parentNode.removeChild(modalEl);
    modalEl = null;
  }

  function bindAuthFile(path, btn) {
    if (!path) return;
    var old = btn.textContent;
    btn.textContent = '绑定中…';
    btn.disabled = true;
    api('/api/bridges', 'POST', { action: 'account', id: activeId, authFile: path })
      .then(function (r) {
        if (r && r.ok) { window.location.reload(); return; }
        btn.textContent = old;
        btn.disabled = false;
        alert('绑定失败：' + ((r && r.error) || '未知错误'));
      }).catch(function (e) {
        btn.textContent = old;
        btn.disabled = false;
        alert('绑定失败：' + String(e && e.message || e));
      });
  }

  function pollDeviceLogin(state, id, msgEl) {
    var tries = 0;
    function tick() {
      if (tries > 150 || !modalEl || !msgEl.parentNode) {
        msgEl.textContent = '等待授权超时，请重新发起登录';
        return;
      }
      setTimeout(function () {
        if (!modalEl || !msgEl.parentNode) return;
        api('/api/bridges', 'POST', { action: 'device-login-poll', id: id, state: state })
          .then(function (r) {
            if (!r || !r.ok) { msgEl.textContent = '查询登录状态失败：' + ((r && r.error) || '未知错误'); return; }
            if (r.status === 'ready') {
              msgEl.textContent = '登录成功，正在刷新控制台…';
              setTimeout(function () { window.location.reload(); }, 600);
              return;
            }
            tries += 1;
            msgEl.textContent = '等待浏览器授权完成…（' + (tries * 2) + 's）';
            tick();
          }).catch(function (e) {
            msgEl.textContent = '查询登录状态失败：' + String(e && e.message || e);
          });
      }, 2000);
    }
    tick();
  }

  function startDeviceLogin(region, statusEl) {
    statusEl.innerHTML = '';
    var msg = document.createElement('div');
    msg.textContent = '正在申请' + (region === 'global' ? '国际版' : '国内版') + '登录码…';
    statusEl.appendChild(msg);
    api('/api/bridges', 'POST', { action: 'device-login', id: activeId, region: region })
      .then(function (r) {
        if (!r || !r.ok || !r.state || !r.url) {
          msg.textContent = '发起登录失败：' + ((r && r.error) || '未知错误');
          return;
        }
        msg.textContent = '请在浏览器打开授权链接并登录（等待授权…）';
        var a = document.createElement('a');
        a.href = r.url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = '打开授权页面 ↗';
        a.style.cssText = 'display:inline-block;margin-top:8px;color:var(--primary);text-decoration:underline';
        statusEl.appendChild(a);
        pollDeviceLogin(r.state, activeId, msg);
      }).catch(function (e) {
        msg.textContent = '发起登录失败：' + String(e && e.message || e);
      });
  }

  function section(title, hint) {
    var s = document.createElement('div');
    s.style.cssText = 'margin-bottom:18px';
    var h = document.createElement('div');
    h.textContent = title;
    h.style.cssText = 'font-weight:700;margin-bottom:6px';
    var p = document.createElement('div');
    p.textContent = hint;
    p.style.cssText = 'color:var(--muted);font-size:11.5px;line-height:1.5;margin-bottom:10px';
    s.appendChild(h);
    s.appendChild(p);
    return { el: s, parent: s };
  }

  function openAccountModal() {
    closeAccountModal();
    var inst = instances.find(function (x) { return x.id === activeId; });
    var wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);padding:20px';
    var panel = document.createElement('div');
    panel.style.cssText = 'width:min(580px,100%);max-height:86vh;overflow:auto;border-radius:14px;background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow-popover);color:var(--text);font-family:inherit;font-size:13px;padding:20px 22px';
    wrap.appendChild(panel);
    wrap.onclick = function (e) { if (e.target === wrap) closeAccountModal(); };
    panel.onclick = function (e) { e.stopPropagation(); };

    var head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:16px';
    var title = document.createElement('div');
    title.textContent = (inst ? ('桥' + inst.id + '（:' + inst.port + '）') : '当前桥') + ' · 账号连接';
    title.style.cssText = 'font-size:16px;font-weight:700';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.title = '关闭';
    close.style.cssText = 'background:none;border:none;color:var(--muted);font-size:22px;line-height:1;cursor:pointer';
    close.onclick = closeAccountModal;
    head.appendChild(title);
    head.appendChild(close);
    panel.appendChild(head);

    /* ① 设备码登录：新用户/新账号/国际版账号的通用入口，不依赖任何桌面端文件 */
    var s1 = section('① 登录新账号（推荐）', '直接在当前桥内完成授权，凭据只写本桥独立目录，不影响其它桥；国际版账号请选「国际版登录」。');
    var btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
    ['cn', 'global'].forEach(function (region) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = region === 'global' ? '国际版登录（www.workbuddy.ai）' : '国内版登录（www.workbuddy.cn）';
      b.style.cssText = grayCss();
      b.onclick = function () { startDeviceLogin(region, statusEl); };
      btnRow.appendChild(b);
    });
    var statusEl = document.createElement('div');
    statusEl.style.cssText = 'margin-top:10px;font-size:12px;line-height:1.6;color:var(--text-secondary)';
    s1.parent.appendChild(btnRow);
    s1.parent.appendChild(statusEl);
    panel.appendChild(s1.el);

    /* ② 绑定桌面端已登录账号：自动发现 + 手动路径 */
    var s2 = section('② 绑定本机桌面端已登录的账号', '新桥默认隔离，不会自动读取桌面端登录文件；仅列出当前有效登录（每账号一条，不含历史快照），点「绑定」即显式绑定到此桥。');
    var listEl = document.createElement('div');
    listEl.style.cssText = 'margin-bottom:10px';
    s2.parent.appendChild(listEl);
    var pathRow = document.createElement('div');
    pathRow.style.cssText = 'display:flex;gap:8px;align-items:center';
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '或手动填写 .info 登录文件完整路径';
    input.style.cssText = 'flex:1;min-width:0;height:30px;padding:0 10px;border-radius:8px;background:var(--surface-subtle);border:1px solid var(--border);color:var(--text);font-family:inherit;font-size:12px';
    var pathBtn = document.createElement('button');
    pathBtn.type = 'button';
    pathBtn.textContent = '按路径绑定';
    pathBtn.style.cssText = grayCss();
    pathBtn.onclick = function () { bindAuthFile(input.value.trim().replace(/^"|"$/g, ''), pathBtn); };
    pathRow.appendChild(input);
    pathRow.appendChild(pathBtn);
    s2.parent.appendChild(pathRow);
    panel.appendChild(s2.el);

    document.body.appendChild(wrap);
    modalEl = wrap;

    api('/api/bridges/auth-files', 'GET').then(function (r) {
      if (!modalEl || !listEl.parentNode) return;
      var files = (r && r.files) || [];
      if (!files.length) {
        listEl.textContent = '未在常见桌面端目录发现登录文件，请用上方设备码登录或手动填写路径。';
        return;
      }
      files.forEach(function (f) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;background:var(--surface-subtle)';
        var info = document.createElement('div');
        info.style.cssText = 'flex:1;min-width:0';
        var t = document.createElement('div');
        t.textContent = f.label + ' · ' + (f.uid ? f.uid.slice(0, 8) + '…' : '未识别 uid') + (f.active ? ' · 当前登录' : '');
        t.style.cssText = 'font-weight:600';
        var sub = document.createElement('div');
        sub.textContent = f.name + ' · ' + String(f.mtime || '').slice(0, 16).replace('T', ' ');
        sub.style.cssText = 'color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
        info.appendChild(t);
        info.appendChild(sub);
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = '绑定';
        b.style.cssText = grayCss();
        b.onclick = function () { bindAuthFile(f.path, b); };
        row.appendChild(info);
        row.appendChild(b);
        listEl.appendChild(row);
      });
    }).catch(function () {
      listEl.textContent = '扫描登录文件失败，请用上方设备码登录或手动填写路径。';
    });
  }

  function render(force) {
    if (!box) return;
    var sig = activeId + '|' + instances.map(function (x) {
      var st = bridgeState(x);
      return x.id + ':' + st.tone + ':' + st.text;
    }).join(',');
    if (!force && sig === lastSig) return;
    lastSig = sig;
    box.innerHTML = '';
    instances.forEach(function (inst) { box.appendChild(pill(inst)); });
    box.appendChild(addButton());
    box.appendChild(removeButton());
    box.appendChild(accountButton());
  }

  function ensureStyle() {
    if (document.getElementById('wb-bridge-tabs-style')) return;
    var st = document.createElement('style');
    st.id = 'wb-bridge-tabs-style';
    st.textContent = [
      '@media (max-width:1100px){#wb-bridge-tabs{gap:4px}#wb-bridge-tabs>button{padding:0 8px!important;font-size:11px!important}}',
      '@media (max-width:760px){#wb-bridge-tabs>button:not(#wb-bridge-add):not(#wb-bridge-remove){display:none!important}}',
    ].join('\n');
    document.head.appendChild(st);
  }

  function mount() {
    ensureStyle();
    var badge = document.getElementById('badge');
    if (!badge || !badge.parentNode) return false;
    /* 上游 #badge 保持原样显示；本标签栏插在其后、语言切换按钮之前 */
    if (box && box.parentElement === badge.parentNode) return true;
    if (!box) {
      box = document.createElement('div');
      box.id = 'wb-bridge-tabs';
      box.style.cssText = 'display:inline-flex;align-items:center;gap:6px';
      render(true);
    }
    badge.parentNode.insertBefore(box, badge.nextSibling);
    return true;
  }

  function refresh() {
    api('/api/bridges', 'GET').then(function (r) {
      if (!r || !Array.isArray(r.instances) || !r.instances.length) return;
      instances = r.instances;
      if (!instances.some(function (x) { return x.id === activeId; })) {
        activeId = r.activeId || instances[0].id;
        localStorage.setItem(KEY, String(activeId));
      }
      render();
      mount();
    }).catch(function () {});
  }

  setInterval(function () { mount(); }, 600);
  setInterval(refresh, 5000);
  refresh();
  mount();
})();
