/**
 * admin.js —— 管理后台逻辑
 *
 * 职责：
 * 1. 密码登录（POST /api/admin/login），会话 token 存 sessionStorage；
 * 2. 待审核 / 已通过两个列表（GET /api/admin/issues?status=...）；
 * 3. 通过、编辑、删除、下架操作（均经 Worker 鉴权后改 GitHub Issue）；
 * 4. API 未配置时进入演示模式：免登录看示例数据，操作按钮禁用并给出提示。
 */
(function () {
  'use strict';

  var config = window.LIFE_TIPS_CONFIG || {};
  var API_BASE = (config.API_BASE || '').replace(/\/$/, '');
  var CATEGORIES = ['饮食', '健康', '家居', '出行', '省钱', '安全', '其他'];
  var TOKEN_KEY = 'life-tips-admin-token';

  var state = {
    demo: !API_BASE,
    status: 'pending',     // 当前标签页：pending | approved
    items: [],             // 当前列表条目
    editing: null,         // 正在编辑的条目
  };

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }
  /* Toast 轻提示：审批反馈固定底部，不怕错过顶部消息条 */
  var toastTimer = null;
  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    requestAnimationFrame(function () { el.classList.add('show'); });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { el.hidden = true; }, 200);
    }, 3200);
  }
  /* 确认弹窗（替代原生 confirm）：返回 Promise<boolean>，破坏性操作红按钮 */
  var confirmResolve = null;
  var confirmTrigger = null;
  function askConfirm(text, danger) {
    $('confirm-desc').textContent = text;
    var okBtn = $('confirm-ok');
    okBtn.textContent = danger ? '确定删除' : '确定';
    okBtn.className = 'btn ' + (danger ? 'btn-confirm-danger' : 'btn-primary');
    confirmTrigger = document.activeElement;
    $('confirm-mask').classList.add('open');
    document.body.style.overflow = 'hidden';
    $('confirm-cancel').focus(); // 默认焦点在取消，防误触
    return new Promise(function (resolve) { confirmResolve = resolve; });
  }
  function closeConfirm(result) {
    $('confirm-mask').classList.remove('open');
    if (!$('edit-mask').classList.contains('open')) document.body.style.overflow = '';
    if (confirmTrigger && confirmTrigger.focus) confirmTrigger.focus();
    if (confirmResolve) confirmResolve(result);
    confirmResolve = null;
  }
  $('confirm-ok').addEventListener('click', function () { closeConfirm(true); });
  $('confirm-cancel').addEventListener('click', function () { closeConfirm(false); });
  $('confirm-mask').addEventListener('click', function (e) {
    if (e.target === $('confirm-mask')) closeConfirm(false);
  });
  /* 字段就近错误 */
  function fieldError(id, text) {
    var input = $(id);
    var err = $(id + '-err');
    if (err) { err.textContent = text || ''; err.hidden = !text; }
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    return !text;
  }

  function showMsg(id, text, ok) {
    var el = $(id);
    el.textContent = text;
    el.className = 'form-msg show ' + (ok ? 'ok' : 'err');
    if (ok) setTimeout(function () { el.className = 'form-msg'; }, 3500);
  }

  /* ---------- API 请求封装（自动带会话 token） ---------- */
  function api(path, options) {
    options = options || {};
    options.headers = Object.assign(
      { 'Content-Type': 'application/json' },
      options.headers || {},
      sessionStorage.getItem(TOKEN_KEY)
        ? { Authorization: 'Bearer ' + sessionStorage.getItem(TOKEN_KEY) }
        : {}
    );
    return fetch(API_BASE + path, options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (r.status === 401) { logout(); throw new Error('登录已过期，请重新登录'); }
        if (!r.ok) throw new Error(data.error || ('请求失败 HTTP ' + r.status));
        return data;
      });
    });
  }

  /* ---------- 登录 / 退出 ---------- */
  function showAdmin() {
    $('login-section').hidden = true;
    $('admin-section').hidden = false;
    $('logout-btn').hidden = state.demo;
    if (state.demo) $('admin-demo-banner').classList.add('show');
    loadList();
  }
  function logout() {
    sessionStorage.removeItem(TOKEN_KEY);
    $('admin-section').hidden = true;
    $('login-section').hidden = false;
    $('logout-btn').hidden = true;
  }
  $('logout-btn').addEventListener('click', logout);

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (state.demo) return showMsg('login-msg', '演示模式无需登录，刷新页面即可查看示例后台。', false);
    if (!$('admin-password').value) {
      showMsg('login-msg', '请输入管理员密码。', false);
      return $('admin-password').focus();
    }
    var btn = $('login-btn');
    btn.disabled = true;
    btn.textContent = '登录中……';
    api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password: $('admin-password').value }),
    })
      .then(function (data) {
        sessionStorage.setItem(TOKEN_KEY, data.token);
        showAdmin();
      })
      .catch(function (err) { showMsg('login-msg', err.message, false); })
      .finally(function () { btn.disabled = false; btn.textContent = '登录'; });
  });

  /* ---------- 列表渲染 ---------- */
  function demoItems(status) {
    // 演示模式：已通过用示例数据，待审核造两条示例
    if (status === 'approved') return window.LIFE_TIPS_DEMO || [];
    return [
      { id: 'demo-p1', category: '省钱', title: '（示例待审核）话费套餐每年复查一次', content: '运营商经常悄悄下线旧套餐或推出更便宜的新套餐，每年打一次客服电话问问有没有更合适的，能省不少。', source: '', author: '网友甲', createdAt: '2026-12-28T10:00:00Z' },
      { id: 'demo-p2', category: '安全', title: '（示例待审核）快递面单别整张扔', content: '面单上有姓名电话地址，扔之前涂掉或撕碎，避免个人信息被收集。', source: '', author: '网友乙', createdAt: '2026-12-29T10:00:00Z' },
    ];
  }

  function renderList() {
    var listEl = $('admin-list');
    $('admin-empty').hidden = state.items.length > 0;
    $('admin-empty-text').textContent =
      state.status === 'pending' ? '暂无待审核内容，喝杯茶休息一下。' : '还没有已通过的内容。';
    listEl.innerHTML = state.items.map(function (t, i) {
      var actions = state.status === 'pending'
        ? '<button class="btn btn-primary btn-sm" data-act="approve" data-idx="' + i + '">通过</button>' +
          '<button class="btn btn-ghost btn-sm" data-act="edit" data-idx="' + i + '">编辑</button>' +
          '<button class="btn btn-danger btn-sm" data-act="delete" data-idx="' + i + '">删除</button>'
        : '<button class="btn btn-ghost btn-sm" data-act="edit" data-idx="' + i + '">编辑</button>' +
          '<button class="btn btn-ghost btn-sm" data-act="unpublish" data-idx="' + i + '">下架</button>' +
          '<button class="btn btn-danger btn-sm" data-act="delete" data-idx="' + i + '">删除</button>';
      return '<article class="admin-item">' +
        '<span class="tag" data-cat="' + esc(t.category) + '">' + esc(t.category) + '</span>' +
        '<h3>' + esc(t.title) + '</h3>' +
        '<div class="content">' + esc(t.content) + '</div>' +
        '<div class="meta">' + esc(t.author ? '来自 ' + t.author : '匿名上报') +
          ' · ' + esc(fmtDate(t.createdAt)) +
          (t.source ? ' · 来源：' + esc(t.source) : '') + '</div>' +
        '<div class="admin-actions">' + actions + '</div>' +
        '</article>';
    }).join('');
    listEl.querySelectorAll('[data-act]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        handleAction(btn.dataset.act, state.items[Number(btn.dataset.idx)]);
      });
    });
  }

  function loadList() {
    if (state.demo) {
      state.items = demoItems(state.status);
      $('count-pending').textContent = '(' + demoItems('pending').length + ')';
      $('count-approved').textContent = '(' + demoItems('approved').length + ')';
      renderList();
      return;
    }
    $('admin-loading').hidden = false;
    $('admin-list').innerHTML = '';
    $('admin-empty').hidden = true;
    api('/api/admin/issues?status=' + state.status)
      .then(function (data) {
        state.items = data.issues || [];
        // 同步当前标签页计数（真实模式此前一直不显示数字）
        $('count-' + state.status).textContent = '(' + state.items.length + ')';
        renderList();
      })
      .catch(function (err) { showMsg('admin-msg', err.message, false); })
      .finally(function () { $('admin-loading').hidden = true; });
  }

  /* ---------- 标签页切换 ---------- */
  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (t) {
        t.classList.remove('active');
        t.setAttribute('aria-pressed', 'false');
      });
      tab.classList.add('active');
      tab.setAttribute('aria-pressed', 'true');
      state.status = tab.dataset.status;
      loadList();
    });
  });

  /* ---------- 操作：通过 / 删除 / 下架 / 编辑 ---------- */
  function handleAction(act, item) {
    if (!item) return;
    if (state.demo) {
      return showMsg('admin-msg', '演示模式下不能真正操作，部署 Worker 后即可使用。', false);
    }
    if (act === 'edit') return openEdit(item);
    var confirmText = {
      approve: '通过这条常识并展示在首页？',
      delete: '确定删除这条内容？删除后不再展示。',
      unpublish: '下架这条内容？它会回到待审核列表。',
    }[act];
    askConfirm(confirmText, act === 'delete').then(function (yes) {
      if (!yes) return;
      // 禁用全部操作按钮防重复提交，当前按钮显示进行中
      var btns = document.querySelectorAll('#admin-list [data-act]');
      btns.forEach(function (b) { b.disabled = true; });
      api('/api/admin/' + act, {
        method: 'POST',
        body: JSON.stringify({ id: item.id }),
      })
        .then(function () {
          toast({ approve: '已通过，首页已展示', delete: '已删除', unpublish: '已下架，回到待审核' }[act] || '操作成功');
          loadList();
        })
        .catch(function (err) {
          showMsg('admin-msg', err.message, false);
          btns.forEach(function (b) { b.disabled = false; });
        });
    });
  }

  /* ---------- 编辑弹窗 ---------- */
  var editCategory = $('e-category');
  editCategory.innerHTML = CATEGORIES.map(function (c) {
    return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
  }).join('');

  function openEdit(item) {
    state.editing = item;
    editCategory.value = item.category;
    $('e-author').value = item.author || '';
    $('e-title').value = item.title || '';
    $('e-content').value = item.content || '';
    $('e-source').value = item.source || '';
    editTrigger = document.activeElement;
    $('edit-mask').classList.add('open');
    document.body.style.overflow = 'hidden';
    $('e-title').focus();
    // 待审核条目才显示「保存并通过」
    $('edit-save-approve').hidden = state.status !== 'pending';
  }
  var editTrigger = null;
  function closeEdit() {
    $('edit-mask').classList.remove('open');
    document.body.style.overflow = '';
    state.editing = null;
    if (editTrigger && editTrigger.focus) editTrigger.focus();
    editTrigger = null;
  }
  /* Esc 关闭弹窗（确认弹窗优先）；Tab 焦点陷阱 */
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if ($('confirm-mask').classList.contains('open')) closeConfirm(false);
      else if ($('edit-mask').classList.contains('open')) closeEdit();
      return;
    }
    if (e.key !== 'Tab') return;
    var mask = document.querySelector('.modal-mask.open');
    if (!mask) return;
    var focusables = mask.querySelectorAll('button:not([disabled]), input, select, textarea, a[href]');
    if (!focusables.length) return;
    var first = focusables[0];
    var last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  $('edit-mask').addEventListener('click', function (e) {
    if (e.target === $('edit-mask') || e.target.closest('[data-close]')) closeEdit();
  });

  function saveEdit(approveAfter) {
    if (!state.editing) return;
    if (state.demo) return showMsg('edit-msg', '演示模式下不能真正保存。', false);
    var payload = {
      id: state.editing.id,
      category: editCategory.value,
      title: $('e-title').value.trim(),
      content: $('e-content').value.trim(),
      source: $('e-source').value.trim(),
      author: $('e-author').value.trim(),
      approve: !!approveAfter,
    };
    var titleOk = fieldError('e-title', payload.title.length < 4 ? '标题至少 4 个字。' : '');
    var contentOk = fieldError('e-content', payload.content.length < 10 ? '内容至少 10 个字。' : '');
    if (!titleOk) return $('e-title').focus();
    if (!contentOk) return $('e-content').focus();
    var saveBtns = [$('edit-save'), $('edit-save-approve')];
    saveBtns.forEach(function (b) { b.disabled = true; });
    api('/api/admin/edit', { method: 'POST', body: JSON.stringify(payload) })
      .then(function () {
        closeEdit();
        toast(approveAfter ? '已保存并通过' : '已保存修改');
        loadList();
      })
      .catch(function (err) { showMsg('edit-msg', err.message, false); })
      .finally(function () { saveBtns.forEach(function (b) { b.disabled = false; }); });
  }
  $('edit-form').addEventListener('submit', function (e) {
    e.preventDefault();
    saveEdit(false);
  });
  $('edit-save-approve').addEventListener('click', function () { saveEdit(true); });

  /* ---------- 启动：演示模式免登录；已登录直接进后台 ---------- */
  if (state.demo || sessionStorage.getItem(TOKEN_KEY)) {
    showAdmin();
  }
})();
