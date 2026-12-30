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
    var btn = $('login-btn');
    btn.disabled = true;
    api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password: $('admin-password').value }),
    })
      .then(function (data) {
        sessionStorage.setItem(TOKEN_KEY, data.token);
        showAdmin();
      })
      .catch(function (err) { showMsg('login-msg', err.message, false); })
      .finally(function () { btn.disabled = false; });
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
        renderList();
      })
      .catch(function (err) { showMsg('admin-msg', err.message, false); })
      .finally(function () { $('admin-loading').hidden = true; });
  }

  /* ---------- 标签页切换 ---------- */
  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
      tab.classList.add('active');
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
    if (!window.confirm(confirmText)) return;
    api('/api/admin/' + act, {
      method: 'POST',
      body: JSON.stringify({ id: item.id }),
    })
      .then(function () {
        showMsg('admin-msg', '操作成功', true);
        loadList();
      })
      .catch(function (err) { showMsg('admin-msg', err.message, false); });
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
    $('edit-mask').classList.add('open');
    document.body.style.overflow = 'hidden';
    // 待审核条目才显示「保存并通过」
    $('edit-save-approve').hidden = state.status !== 'pending';
  }
  function closeEdit() {
    $('edit-mask').classList.remove('open');
    document.body.style.overflow = '';
    state.editing = null;
  }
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
    if (payload.title.length < 4 || payload.content.length < 10) {
      return showMsg('edit-msg', '标题至少 4 个字，内容至少 10 个字。', false);
    }
    api('/api/admin/edit', { method: 'POST', body: JSON.stringify(payload) })
      .then(function () {
        closeEdit();
        showMsg('admin-msg', approveAfter ? '已保存并通过' : '已保存修改', true);
        loadList();
      })
      .catch(function (err) { showMsg('edit-msg', err.message, false); });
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
