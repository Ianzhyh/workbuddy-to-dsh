/* WorkBuddy 多桥顶部标签栏（本地定制，不依赖 React 构建）
 * 样式基准：上游 #badge「桥运行中」胶囊（h-28 / px-2.5 / 11.5px / --ok-*）
 * 布局：
 *   - 单桥默认态：保留上游 #badge 原样，仅在其后显示轻量「＋ 添加桥」按钮，零多余禁用按钮噪音；
 *   - 多桥态（>= 2 实例）：显示「桥1」「桥2」… 三态胶囊（运行中 / 待登录 / 异常 / 已停止）
 *     及「＋ 添加桥」、以及当前为额外桥时的「绑定账号」「－ 删除桥」按钮。
 */
(function () {
  'use strict';
  if (window.__WB_BRIDGE_TABS_LOADED) return;
  window.__WB_BRIDGE_TABS_LOADED = true;
  var KEY = 'wb.bridge.active';
  var activeId = Number(localStorage.getItem(KEY)) || 1;
  var instances = [];
  var box = null;
  var syncing = false;
  var lastSig = '';
  var modalEl = null;
  var activePollTimer = null;
  var activeLogin = null;

  function isEn() {
    try {
      var lang = String(document.documentElement.getAttribute('lang') || localStorage.getItem('wb-lang') || '').toLowerCase();
      return lang.indexOf('en') === 0;
    } catch (e) { return false; }
  }
  function tr(zh, en) { return isEn() ? en : zh; }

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

  /* 让控制台页面现有的全部 /api/* 调用自动指向当前选中的桥 */
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : ((input && input.url) || '');
    if (url.charAt(0) === '/' && url.indexOf('/api/') === 0) {
      init = init || {};
      var h = {};
      if (input && typeof Request !== 'undefined' && input instanceof Request && input.headers) {
        input.headers.forEach(function (v, k) { h[k] = v; });
      }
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

  function pillCss(tone, active) {
    var v = tone === 'ok' ? 'ok' : (tone === 'warn' ? 'warn' : 'fail');
    var dot = 'var(--' + v + '-dot)';
    return [
      'display:inline-flex', 'align-items:center', 'gap:6px', 'height:28px', 'padding:0 10px',
      'border-radius:999px', 'font-size:11.5px', 'font-weight:' + (active ? '700' : '600'), 'line-height:1',
      'white-space:nowrap', 'cursor:pointer', 'font-family:inherit',
      'transition:background-color .15s ease,border-color .15s ease',
      'background:' + (active ? 'color-mix(in srgb, ' + dot + ' 24%, transparent)' : 'var(--' + v + '-soft)'),
      'color:var(--' + v + ')',
      'border:1px solid ' + (active ? 'color-mix(in srgb, ' + dot + ' 64%, transparent)' : 'var(--' + v + '-border)'),
      active ? 'box-shadow:inset 0 0 0 1px color-mix(in srgb, ' + dot + ' 18%, transparent)' : '',
    ].join(';');
  }

  function grayCss() {
    return [
      'display:inline-flex', 'align-items:center', 'justify-content:center', 'height:28px', 'padding:0 10px',
      'border-radius:999px', 'font-size:11.5px', 'font-weight:600', 'line-height:1',
      'white-space:nowrap', 'cursor:pointer', 'font-family:inherit',
      'transition:background-color .15s ease,border-color .15s ease,color .15s ease',
      'background:var(--surface)', 'color:var(--text-secondary)', 'border:1px solid var(--border-strong, var(--border))',
    ].join(';');
  }

  function dotSpan(tone, active) {
    var v = tone === 'ok' ? 'ok' : (tone === 'warn' ? 'warn' : 'fail');
    var dot = document.createElement('span');
    dot.style.cssText = 'width:6px;height:6px;border-radius:50%;display:inline-block;flex:none;background:var(--' + v + '-dot)'
      + (active ? ';box-shadow:0 0 0 2px color-mix(in srgb, var(--' + v + '-dot) 28%, transparent)' : '');
    return dot;
  }

  function showBanner(text, tone) {
    var el = document.getElementById('wb-bridge-toast');
    if (el && el.parentNode) el.parentNode.removeChild(el);
    el = document.createElement('div');
    el.id = 'wb-bridge-toast';
    var v = tone === 'ok' ? 'ok' : (tone === 'warn' ? 'warn' : 'fail');
    el.style.cssText = [
      'position:fixed', 'top:62px', 'right:20px', 'z-index:100000',
      'max-width:min(420px,calc(100vw - 32px))', 'padding:10px 14px', 'border-radius:10px',
      'font-size:12.5px', 'line-height:1.45', 'font-family:inherit',
      'background:var(--surface-elevated, var(--surface))',
      'color:var(--' + v + ')', 'border:1px solid var(--' + v + '-border)',
      'box-shadow:var(--shadow-popover)',
    ].join(';');
    el.textContent = String(text || '');
    document.body.appendChild(el);
    setTimeout(function () {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 4200);
  }

  function doAdd(el) {
    if (syncing) return;
    syncing = true;
    var old = el.textContent;
    el.textContent = tr('添加中…', 'Adding…');
    el.disabled = true;
    api('/api/bridges', 'POST', { action: 'add' }).then(function (r) {
      if (r && r.ok && r.id) {
        activeId = r.id;
        localStorage.setItem(KEY, String(activeId));
        window.location.reload();
      } else {
        showBanner(tr('添加桥失败：', 'Failed to add bridge: ') + ((r && r.error) || tr('未知错误', 'Unknown error')), 'fail');
        syncing = false;
        el.disabled = false;
        el.textContent = old;
      }
    }).catch(function (e) {
      showBanner(tr('添加桥失败：', 'Failed to add bridge: ') + String((e && e.message) || e), 'fail');
      syncing = false;
      el.disabled = false;
      el.textContent = old;
    });
  }

  function openConfirmModal(opts) {
    closeAccountModal();
    var wrap = document.createElement('div');
    wrap.id = 'wb-bridge-confirm-modal';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.48);backdrop-filter:blur(6px);padding:20px';
    wrap.onclick = function (e) { if (e.target === wrap) closeAccountModal(); };

    var panel = document.createElement('div');
    panel.style.cssText = 'width:min(420px,100%);border-radius:16px;background:var(--surface-elevated, var(--surface));border:1px solid var(--border-strong, var(--border));box-shadow:var(--shadow-popover);color:var(--text);font-family:inherit;font-size:13px;padding:20px 22px';

    var title = document.createElement('div');
    title.style.cssText = 'font-size:15px;font-weight:700;margin-bottom:8px';
    title.textContent = opts.title || tr('确认操作', 'Confirm');
    panel.appendChild(title);

    var desc = document.createElement('div');
    desc.style.cssText = 'font-size:12.5px;line-height:1.6;color:var(--text-secondary, var(--muted));margin-bottom:18px';
    desc.textContent = opts.message || '';
    panel.appendChild(desc);

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.style.cssText = grayCss() + ';border-radius:9px;height:32px;padding:0 14px';
    cancelBtn.textContent = tr('取消', 'Cancel');
    cancelBtn.onclick = closeAccountModal;

    var okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'justify-content:center', 'height:32px', 'padding:0 14px',
      'border-radius:9px', 'font-size:12px', 'font-weight:600', 'line-height:1', 'cursor:pointer', 'font-family:inherit',
      'background:var(--fail)', 'color:#ffffff', 'border:1px solid transparent',
    ].join(';');
    okBtn.textContent = opts.confirmText || tr('确认', 'Confirm');
    okBtn.onclick = function () {
      closeAccountModal();
      if (typeof opts.onConfirm === 'function') opts.onConfirm();
    };

    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    panel.appendChild(actions);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
    modalEl = wrap;
    document.addEventListener('keydown', onModalKeyDown);
    setTimeout(function () { try { cancelBtn.focus(); } catch (e) {} }, 0);
  }

  function doRemove(el) {
    if (syncing) return;
    var inst = instances.find(function (x) { return x.id === activeId; });
    if (!inst || instances.length <= 1 || activeId === 1) return;
    var confirmMsg = tr(
      '确定删除桥' + inst.id + '（端口 ' + inst.port + '）吗？该桥实例与端口将被停止并移除，不会影响桥1。',
      'Remove Bridge ' + inst.id + ' (port ' + inst.port + ')? The instance will be stopped and removed without affecting Bridge 1.',
    );
    openConfirmModal({
      title: tr('删除桥实例', 'Remove bridge instance'),
      message: confirmMsg,
      confirmText: tr('确认删除', 'Remove'),
      onConfirm: function () {
        if (syncing) return;
        syncing = true;
        var old = el.textContent;
        el.textContent = tr('删除中…', 'Removing…');
        el.disabled = true;
        api('/api/bridges', 'POST', { action: 'remove', id: inst.id }).then(function (r) {
          if (r && r.ok) {
            activeId = r.activeId || instances.find(function (x) { return x.id !== inst.id; }).id;
            localStorage.setItem(KEY, String(activeId));
            window.location.reload();
          } else {
            showBanner(tr('删除桥失败：', 'Failed to remove bridge: ') + ((r && r.error) || tr('未知错误', 'Unknown error')), 'fail');
            syncing = false;
            el.disabled = false;
            el.textContent = old;
          }
        }).catch(function (e) {
          showBanner(tr('删除桥失败：', 'Failed to remove bridge: ') + String((e && e.message) || e), 'fail');
          syncing = false;
          el.disabled = false;
          el.textContent = old;
        });
      },
    });
  }

  function addButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-add';
    el.title = tr('新增一个独立端口的桥实例（可同时挂载多个账号）', 'Add an isolated bridge instance on a new port');
    el.style.cssText = grayCss();
    el.textContent = instances.length > 1 ? tr('＋ 桥', '＋') : tr('＋ 添加桥', '＋ Add bridge');
    el.onclick = function () { doAdd(el); };
    return el;
  }

  function removeButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-remove';
    el.title = tr('删除当前选中的额外桥实例', 'Remove the currently selected extra bridge');
    el.style.cssText = grayCss() + ';padding:0 9px';
    el.textContent = tr('删除桥', 'Remove');
    el.onclick = function () { doRemove(el); };
    return el;
  }

  /* 各桥状态胶囊：区分「运行中 / 待登录 / 异常 / 已停止」 */
  function bridgeState(inst) {
    var hErr = String((inst.health && inst.health.error) || '');
    var err = String(inst.error || hErr || '');
    var needsLogin = (inst.health && inst.health.loginRequired)
      || /no local login credential/i.test(hErr)
      || /no local login credential/i.test(err);
    if (needsLogin) {
      return {
        tone: 'warn',
        text: tr('待登录', 'Sign in'),
        title: tr('桥 :' + inst.port + ' 已启动，尚未登录 — 点击「绑定账号」连接账号', 'Bridge :' + inst.port + ' is running; sign in via Bind Account'),
      };
    }
    if (err) return { tone: 'fail', text: tr('异常', 'Error'), title: err };
    if (inst.ok) return { tone: 'ok', text: tr('运行中', 'Running'), title: tr('桥 :' + inst.port + ' 健康检查正常', 'Bridge :' + inst.port + ' healthy') };
    if (inst.running) return { tone: 'warn', text: tr('异常', 'Unhealthy'), title: tr('桥 :' + inst.port + ' 有响应但健康检查未通过', 'Bridge :' + inst.port + ' unhealthy') };
    return { tone: 'fail', text: tr('已停止', 'Stopped'), title: tr('桥 :' + inst.port + ' 未运行', 'Bridge :' + inst.port + ' stopped') };
  }

  function pill(inst) {
    var st = bridgeState(inst);
    var active = inst.id === activeId;
    var el = document.createElement('button');
    el.type = 'button';
    el.title = st.title;
    el.style.cssText = pillCss(st.tone, active);
    el.appendChild(dotSpan(st.tone, active));
    el.appendChild(document.createTextNode(tr('桥', 'B') + inst.id + ' ' + st.text));
    el.onclick = function () {
      if (inst.id === activeId) return;
      activeId = inst.id;
      localStorage.setItem(KEY, String(activeId));
      api('/api/bridges', 'POST', { action: 'select', id: activeId }).then(function () {
        window.location.reload();
      }).catch(function () {
        window.location.reload();
      });
    };
    return el;
  }

  function accountButton() {
    var el = document.createElement('button');
    el.type = 'button';
    el.id = 'wb-bridge-account';
    el.title = tr('给当前额外桥登录新账号或绑定本机桌面端账号（不影响其它桥）', 'Sign in or bind a desktop account for this isolated bridge');
    el.style.cssText = grayCss() + ';padding:0 9px';
    el.textContent = tr('绑定', 'Bind');
    el.onclick = function () { openAccountModal(); };
    return el;
  }

  function onModalKeyDown(e) {
    if (e.key === 'Escape') closeAccountModal();
  }

  function closeAccountModal() {
    if (activePollTimer) {
      clearTimeout(activePollTimer);
      activePollTimer = null;
    }
    if (activeLogin) {
      var pending = activeLogin;
      activeLogin = null;
      api('/api/bridges', 'POST', { action: 'device-login-cancel', id: pending.id, state: pending.state }).catch(function () {});
    }
    document.removeEventListener('keydown', onModalKeyDown);
    if (modalEl && modalEl.parentNode) modalEl.parentNode.removeChild(modalEl);
    modalEl = null;
  }

  function bindAuthFile(path, btn) {
    if (!path) {
      showBanner(tr('请先填写 .info 登录文件完整路径', 'Please enter a valid .info file path'), 'warn');
      return;
    }
    var old = btn.textContent;
    btn.textContent = tr('绑定中…', 'Binding…');
    btn.disabled = true;
    api('/api/bridges', 'POST', { action: 'account', id: activeId, authFile: path })
      .then(function (r) {
        if (r && r.ok) { window.location.reload(); return; }
        btn.textContent = old;
        btn.disabled = false;
        showBanner(tr('绑定失败：', 'Bind failed: ') + ((r && r.error) || tr('未知错误', 'Unknown error')), 'fail');
      }).catch(function (e) {
        btn.textContent = old;
        btn.disabled = false;
        showBanner(tr('绑定失败：', 'Bind failed: ') + String((e && e.message) || e), 'fail');
      });
  }

  function pollDeviceLogin(state, id, msgEl) {
    var tries = 0;
    activeLogin = { id: id, state: state };
    function tick() {
      if (!modalEl || !msgEl.parentNode || !activeLogin || activeLogin.state !== state) return;
      if (tries > 150) {
        activeLogin = null;
        msgEl.textContent = tr('等待授权超时，请重新发起登录', 'Authorization timed out. Please try again.');
        return;
      }
      activePollTimer = setTimeout(function () {
        activePollTimer = null;
        if (!modalEl || !msgEl.parentNode || !activeLogin || activeLogin.state !== state) return;
        api('/api/bridges', 'POST', { action: 'device-login-poll', id: id, state: state })
          .then(function (r) {
            if (!activeLogin || activeLogin.state !== state) return;
            if (!r || !r.ok) {
              activeLogin = null;
              msgEl.textContent = tr('查询登录状态失败：', 'Login check failed: ') + ((r && r.error) || tr('未知错误', 'Unknown error'));
              return;
            }
            if (r.status === 'ready') {
              activeLogin = null;
              msgEl.textContent = tr('登录成功，正在刷新控制台…', 'Signed in — reloading console…');
              setTimeout(function () { window.location.reload(); }, 500);
              return;
            }
            if (r.status === 'expired' || r.status === 'failed' || r.status === 'error' || r.status === 'cancelled') {
              activeLogin = null;
              msgEl.textContent = r.error || tr('登录未完成，请重新发起授权', 'Sign-in did not complete. Please retry.');
              return;
            }
            tries += 1;
            msgEl.textContent = tr('等待浏览器授权完成…（', 'Waiting for browser authorization… (') + (tries * 2) + 's)';
            tick();
          }).catch(function (e) {
            if (!activeLogin || activeLogin.state !== state) return;
            activeLogin = null;
            msgEl.textContent = tr('查询登录状态失败：', 'Login check failed: ') + String((e && e.message) || e);
          });
      }, 2000);
    }
    tick();
  }

  function startDeviceLogin(region, statusEl) {
    if (activePollTimer) { clearTimeout(activePollTimer); activePollTimer = null; }
    if (activeLogin) {
      var prev = activeLogin;
      activeLogin = null;
      api('/api/bridges', 'POST', { action: 'device-login-cancel', id: prev.id, state: prev.state }).catch(function () {});
    }
    statusEl.innerHTML = '';
    var msg = document.createElement('div');
    msg.textContent = region === 'global'
      ? tr('正在申请国际版登录码…', 'Requesting Global sign-in URL…')
      : tr('正在申请国内版登录码…', 'Requesting China sign-in URL…');
    statusEl.appendChild(msg);
    api('/api/bridges', 'POST', { action: 'device-login', id: activeId, region: region })
      .then(function (r) {
        if (!r || !r.ok || !r.state || !r.url || !/^https?:\/\//i.test(String(r.url))) {
          msg.textContent = tr('发起登录失败：', 'Failed to start sign-in: ') + ((r && r.error) || tr('未知错误', 'Unknown error'));
          return;
        }
        msg.textContent = tr('请在浏览器打开授权链接并登录（等待授权…）', 'Open the link in your browser to complete sign-in:');
        var a = document.createElement('a');
        a.href = String(r.url);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = tr('打开授权页面 ↗', 'Open authorization page ↗');
        a.style.cssText = 'display:inline-block;margin-top:8px;color:var(--primary);text-decoration:underline';
        statusEl.appendChild(a);
        pollDeviceLogin(r.state, activeId, msg);
      }).catch(function (e) {
        msg.textContent = tr('发起登录失败：', 'Failed to start sign-in: ') + String((e && e.message) || e);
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
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.style.cssText = 'width:min(580px,100%);max-height:86vh;overflow:auto;border-radius:14px;background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow-popover);color:var(--text);font-family:inherit;font-size:13px;padding:20px 22px';
    wrap.appendChild(panel);
    wrap.onclick = function (e) { if (e.target === wrap) closeAccountModal(); };
    panel.onclick = function (e) { e.stopPropagation(); };

    var head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:16px';
    var title = document.createElement('div');
    title.textContent = (inst ? (tr('桥', 'Bridge ') + inst.id + '（:' + inst.port + '）') : tr('当前桥', 'Current bridge')) + tr(' · 账号连接', ' · Account');
    title.style.cssText = 'font-size:16px;font-weight:700';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.title = tr('关闭', 'Close');
    close.setAttribute('aria-label', tr('关闭', 'Close'));
    close.style.cssText = 'background:none;border:none;color:var(--muted);font-size:22px;line-height:1;cursor:pointer';
    close.onclick = closeAccountModal;
    head.appendChild(title);
    head.appendChild(close);
    panel.appendChild(head);

    var s1 = section(
      tr('① 登录新账号（推荐）', '1. Sign in with a new account (Recommended)'),
      tr('直接在当前桥内完成授权，凭据只写本桥独立目录，不影响其它桥；国际版账号请选「国际版登录」。', 'Authorizes directly inside this bridge without affecting other instances.'),
    );
    var btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
    ['cn', 'global'].forEach(function (region) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = region === 'global'
        ? tr('国际版登录（www.workbuddy.ai）', 'Global (www.workbuddy.ai)')
        : tr('国内版登录（www.workbuddy.cn）', 'China (www.workbuddy.cn)');
      b.style.cssText = grayCss();
      b.onclick = function () { startDeviceLogin(region, statusEl); };
      btnRow.appendChild(b);
    });
    var statusEl = document.createElement('div');
    statusEl.style.cssText = 'margin-top:10px;font-size:12px;line-height:1.6;color:var(--text-secondary)';
    s1.parent.appendChild(btnRow);
    s1.parent.appendChild(statusEl);
    panel.appendChild(s1.el);

    var s2 = section(
      tr('② 绑定本机桌面端已登录的账号', '2. Bind a signed-in desktop account'),
      tr('新桥默认隔离，不会自动读取桌面端登录文件；仅列出当前有效登录（每账号一条，不含历史快照），点「绑定」即显式绑定到此桥。', 'Isolated bridges never scan desktop logins automatically. Pick an active login below to bind explicitly.'),
    );
    var listEl = document.createElement('div');
    listEl.style.cssText = 'margin-bottom:10px';
    s2.parent.appendChild(listEl);
    var pathRow = document.createElement('div');
    pathRow.style.cssText = 'display:flex;gap:8px;align-items:center';
    var input = document.createElement('input');
    input.type = 'text';
    input.placeholder = tr('或手动填写 .info 登录文件完整路径', 'Or paste full path to a .info file');
    input.style.cssText = 'flex:1;min-width:0;height:30px;padding:0 10px;border-radius:8px;background:var(--surface-subtle);border:1px solid var(--border);color:var(--text);font-family:inherit;font-size:12px';
    var pathBtn = document.createElement('button');
    pathBtn.type = 'button';
    pathBtn.textContent = tr('按路径绑定', 'Bind path');
    pathBtn.style.cssText = grayCss();
    pathBtn.onclick = function () { bindAuthFile(input.value.trim().replace(/^"|"$/g, ''), pathBtn); };
    pathRow.appendChild(input);
    pathRow.appendChild(pathBtn);
    s2.parent.appendChild(pathRow);
    panel.appendChild(s2.el);

    document.addEventListener('keydown', onModalKeyDown);
    document.body.appendChild(wrap);
    modalEl = wrap;

    api('/api/bridges/auth-files', 'GET').then(function (r) {
      if (!modalEl || !listEl.parentNode) return;
      var files = (r && r.files) || [];
      if (!files.length) {
        listEl.textContent = tr('未在常见桌面端目录发现登录文件，请用上方设备码登录或手动填写路径。', 'No desktop login files found. Use browser sign-in above or paste a path.');
        return;
      }
      files.forEach(function (f) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;background:var(--surface-subtle)';
        var info = document.createElement('div');
        info.style.cssText = 'flex:1;min-width:0';
        var t = document.createElement('div');
        var regionLbl = f.region === 'global' ? tr('国际版', 'Global') : (f.region === 'cn' ? tr('国内版', 'China') : tr('未知区域', 'Unknown'));
        t.textContent = regionLbl + ' · ' + (f.uid ? f.uid.slice(0, 8) + '…' : tr('未识别 uid', 'unknown uid')) + (f.active ? tr(' · 当前登录', ' · active') : '');
        t.style.cssText = 'font-weight:600';
        var sub = document.createElement('div');
        sub.textContent = f.name + ' · ' + String(f.mtime || '').slice(0, 16).replace('T', ' ');
        sub.style.cssText = 'color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
        info.appendChild(t);
        info.appendChild(sub);
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = tr('绑定', 'Bind');
        b.style.cssText = grayCss();
        b.onclick = function () { bindAuthFile(f.path, b); };
        row.appendChild(info);
        row.appendChild(b);
        listEl.appendChild(row);
      });
    }).catch(function () {
      listEl.textContent = tr('扫描登录文件失败，请用上方设备码登录或手动填写路径。', 'Failed to scan desktop login files.');
    });
  }

  function render(force) {
    if (!box) return;
    var multi = instances.length > 1;
    var langKey = isEn() ? 'en' : 'zh';
    var sig = langKey + '|' + activeId + '|' + (multi ? 'M' : 'S') + '|' + instances.map(function (x) {
      var st = bridgeState(x);
      return x.id + ':' + st.tone + ':' + st.text;
    }).join(',');
    if (!force && sig === lastSig) return;
    lastSig = sig;
    box.innerHTML = '';
    if (multi) {
      instances.forEach(function (inst) { box.appendChild(pill(inst)); });
      box.appendChild(addButton());
      if (activeId !== 1) {
        box.appendChild(accountButton());
        box.appendChild(removeButton());
      }
    } else {
      box.appendChild(addButton());
    }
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
    if (document.hidden) return;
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

  window.addEventListener('storage', function (e) {
    if (e.key === KEY && e.newValue) {
      var n = Number(e.newValue);
      if (n && n !== activeId) { activeId = n; render(true); }
    } else if (e.key === 'wb-lang') {
      render(true);
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh();
  });

  if (typeof MutationObserver !== 'undefined') {
    try {
      new MutationObserver(function () { render(); }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['lang'],
      });
    } catch (e) {}
  }

  setInterval(function () {
    mount();
    render();
  }, 800);
  setInterval(refresh, 5000);
  refresh();
  mount();
})();
