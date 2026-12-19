/**
 * 上游新提交提醒弹窗 —— 独立于 React 打包产物，挂在 </body> 前。
 * 只依赖原生 DOM / fetch，零依赖，与项目风格一致。
 *
 * 隐藏逻辑（按用户定义）：
 *   - 点「稍后再说」→ sessionStorage 记 sha，本次打开期间不再提示；
 *   - 点「我已经更新了」→ 调 /api/upstream-commits/ack 把 sha 写进持久基准，
 *     直到上游出现下一个新提交才会再提示。
 *   - 点「查看提交」→ 新标签打开 GitHub，同时按「稍后再说」处理（本次不提示）。
 */
(function () {
  'use strict';

  var SESSION_KEY = 'wb-upstream-dismissed-sha';
  var POLL_MS = 60000; // 每分钟复查一次（同一会话内上游可能又推了新提交）
  var shown = false;

  function zh(s) { return String(s || ''); }

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    // 本地时间，YYYY-MM-DD HH:mm
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function injectStyles() {
    if (document.getElementById('wb-upstream-modal-style')) return;
    var css = [
      '#wb-upstream-mask{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;',
      'background:rgba(0,0,0,.62);backdrop-filter:blur(3px);font-family:inherit;padding:20px;box-sizing:border-box}',
      '#wb-upstream-card{width:min(460px,100%);background:#17181c;color:#e8e9ed;border:1px solid #34363d;',
      'border-radius:14px;box-shadow:0 18px 60px rgba(0,0,0,.55);padding:22px 22px 18px;box-sizing:border-box}',
      '#wb-upstream-card .wb-kicker{display:inline-block;font-size:11px;letter-spacing:.08em;color:#f0a35e;',
      'background:rgba(240,163,94,.12);border:1px solid rgba(240,163,94,.32);border-radius:999px;padding:3px 10px;margin-bottom:14px}',
      '#wb-upstream-card h2{margin:0 0 8px;font-size:18px;font-weight:650;color:#f5f6f8}',
      '#wb-upstream-card .wb-commit{background:#1f2127;border:1px solid #31333b;border-radius:10px;',
      'padding:12px 14px;margin:12px 0 14px;font-size:13px;line-height:1.6}',
      '#wb-upstream-card .wb-date{color:#9aa0ad;font-size:12px;margin-bottom:5px}',
      '#wb-upstream-card .wb-msg{color:#e4e6eb;word-break:break-word}',
      '#wb-upstream-card .wb-disclaimer{color:#e8b071;background:rgba(240,163,94,.08);',
      'border-left:3px solid #f0a35e;border-radius:0 6px 6px 0;padding:9px 12px;font-size:12px;line-height:1.65;margin-bottom:18px}',
      '#wb-upstream-card .wb-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end}',
      '#wb-upstream-card button{font:inherit;font-size:13px;padding:8px 14px;border-radius:8px;cursor:pointer;',
      'border:1px solid #3a3d46;background:#262830;color:#d8dae0;transition:background .15s,border-color .15s}',
      '#wb-upstream-card button:hover{background:#30333d;border-color:#4a4d57}',
      '#wb-upstream-card .wb-primary{background:#f0a35e;border-color:#f0a35e;color:#1a1206;font-weight:600}',
      '#wb-upstream-card .wb-primary:hover{background:#f5b476;border-color:#f5b476}',
      '#wb-upstream-card .wb-dismiss{margin-right:auto;color:#9aa0ad}'
    ].join('');
    var s = document.createElement('style');
    s.id = 'wb-upstream-modal-style';
    s.textContent = css;
    document.head.appendChild(s);
  }

  function dismissSession(sha) {
    try { sessionStorage.setItem(SESSION_KEY, sha); } catch (e) { /* 存储不可用则忽略 */ }
  }

  function close() {
    var m = document.getElementById('wb-upstream-mask');
    if (m && m.parentNode) m.parentNode.removeChild(m);
    shown = false;
  }

  function render(info) {
    if (shown || document.getElementById('wb-upstream-mask')) return;
    injectStyles();
    shown = true;
    var c = info.commit || {};
    var sha = c.sha || '';

    var mask = document.createElement('div');
    mask.id = 'wb-upstream-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');

    var card = document.createElement('div');
    card.id = 'wb-upstream-card';

    var kicker = document.createElement('span');
    kicker.className = 'wb-kicker';
    kicker.textContent = '工作流提醒 · 非强制打断';

    var h2 = document.createElement('h2');
    h2.textContent = '发现新的提交';

    var commit = document.createElement('div');
    commit.className = 'wb-commit';
    var date = document.createElement('div');
    date.className = 'wb-date';
    date.textContent = '提交日期：' + fmtDate(c.date);
    var msg = document.createElement('div');
    msg.className = 'wb-msg';
    msg.textContent = zh(c.message);
    commit.appendChild(date);
    commit.appendChild(msg);

    var disc = document.createElement('div');
    disc.className = 'wb-disclaimer';
    disc.textContent = zh(info.disclaimer);

    var actions = document.createElement('div');
    actions.className = 'wb-actions';

    function mkBtn(label, cls, handler, once) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (cls) b.className = cls;
      if (once === false) b.addEventListener('click', handler);
      else b.addEventListener('click', handler, { once: true });
      return b;
    }

    var later = mkBtn('稍后再说', 'wb-dismiss', function () {
      dismissSession(sha);
      close();
    });

    var ack = mkBtn('我已经更新了', '', function () {
      // 持久确认：把当前 sha 记为新基准，直到上游下一次更新才提示
      // 只有服务端确认 ok 才关闭；否则保持弹窗，用户下次轮询还能看到。
      ack.disabled = true;
      fetch('/api/upstream-commits/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-workbuddy-panel': '1' },
        body: '{}'
      }).then(function (r) {
        return r.json().then(function (body) {
          if (r.ok && body && body.ok) { close(); return; }
          throw new Error((body && body.error) || ('HTTP ' + r.status));
        });
      }).catch(function () {
        // 监听器不能是 once：失败后重新启用按钮时还得能再点一次重试
        ack.disabled = false;
      });
    }, false);

    var applyNow = mkBtn('立即更新', 'wb-primary', function () {
      applyNow.disabled = true;
      var ok = window.confirm(
        '现在立即更新到本地？\n\n' +
        '[确定] = 打开更新窗口，下载上游代码覆盖本地，然后自动重启服务与托盘\n' +
        '[取消] = 稍后再说（本次不更新）');
      if (!ok) { applyNow.disabled = false; return; }
      fetch('/api/upstream-commits/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-workbuddy-panel': '1' },
        body: '{}'
      }).then(function (r) {
        return r.json().then(function (b) { return { r: r, b: b }; });
      }).then(function (x) {
        if (x.r.ok && x.b && x.b.ok) {
          dismissSession(sha);
          close();
          return;
        }
        throw new Error((x.b && x.b.error) || ('HTTP ' + x.r.status));
      }).catch(function (e) {
        applyNow.disabled = false;
        window.alert('启动更新失败：' + ((e && e.message) || e));
      });
    }, false);

    var view = mkBtn('查看提交', 'wb-primary', function () {
      dismissSession(sha);
      if (c.url) window.open(c.url, '_blank', 'noopener,noreferrer');
      close();
    });

    actions.appendChild(later);
    actions.appendChild(ack);
    actions.appendChild(applyNow);
    actions.appendChild(view);

    card.appendChild(kicker);
    card.appendChild(h2);
    card.appendChild(commit);
    card.appendChild(disc);
    card.appendChild(actions);
    mask.appendChild(card);
    document.body.appendChild(mask);
  }

  function check() {
    fetch('/api/upstream-commits', { headers: { 'x-workbuddy-panel': '1' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (info) {
        if (!info || !info.ok || !info.hasUpdate || !info.commit) return;
        var sha = info.commit.sha || '';
        if (!sha) return;
        var dismissed;
        try { dismissed = sessionStorage.getItem(SESSION_KEY); } catch (e) { dismissed = null; }
        if (dismissed === sha) return; // 本次打开期间已处理过
        render(info);
      })
      .catch(function () { /* 控制台未就绪或网络问题：静默，稍后重试 */ });
  }

  function boot() {
    // 等 React 挂载完再检查，避免弹窗盖住尚未渲染的页面
    setTimeout(check, 2500);
    setInterval(check, POLL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
