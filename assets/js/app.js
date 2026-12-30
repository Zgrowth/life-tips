/**
 * app.js —— 首页逻辑
 *
 * 职责：
 * 1. 拉取已通过的知识点（GET /api/tips），失败或未配置 API 时进入演示模式；
 * 2. 分类筛选 + 关键词搜索（前端过滤，数据量小足够用）；
 * 3. 卡片墙渲染与详情弹窗；
 * 4. 上报表单校验与提交（POST /api/submit），可选 Turnstile 人机验证。
 */
(function () {
  'use strict';

  /* ---------- 配置与常量 ---------- */
  var config = window.LIFE_TIPS_CONFIG || {};
  var API_BASE = (config.API_BASE || '').replace(/\/$/, '');
  var CATEGORIES = ['饮食', '健康', '家居', '出行', '省钱', '安全', '其他'];

  /* ---------- 状态 ---------- */
  var state = {
    tips: [],          // 全部已通过条目
    category: '全部',   // 当前分类筛选
    keyword: '',       // 当前搜索关键词
    demo: false,       // 是否演示模式
  };

  /* ---------- DOM 引用 ---------- */
  var $ = function (id) { return document.getElementById(id); };
  var gridEl = $('tips-grid');
  var loadingEl = $('loading-state');
  var emptyEl = $('empty-state');
  var chipsEl = $('category-chips');
  var searchEl = $('search-input');

  /** HTML 转义，防止上报内容注入页面。 */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** 日期格式化：2026-12-20。 */
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  /* ---------- 分类按钮 ---------- */
  function renderChips() {
    var all = ['全部'].concat(CATEGORIES);
    chipsEl.innerHTML = all.map(function (c) {
      return '<button type="button" class="chip' + (c === state.category ? ' active' : '') +
        '" data-cat="' + esc(c) + '">' + esc(c) + '</button>';
    }).join('');
    chipsEl.querySelectorAll('.chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.category = btn.dataset.cat;
        renderChips();
        renderGrid();
      });
    });
  }

  /* ---------- 卡片墙 ---------- */
  function filteredTips() {
    var kw = state.keyword.trim().toLowerCase();
    return state.tips.filter(function (t) {
      if (state.category !== '全部' && t.category !== state.category) return false;
      if (!kw) return true;
      return (t.title + ' ' + t.content + ' ' + (t.author || '')).toLowerCase().indexOf(kw) !== -1;
    });
  }

  function renderGrid() {
    var list = filteredTips();
    loadingEl.hidden = true;
    emptyEl.hidden = list.length > 0;
    gridEl.hidden = list.length === 0;
    gridEl.innerHTML = list.map(function (t, i) {
      return '<button type="button" class="card" data-idx="' + i + '">' +
        '<span class="card-top"><span class="tag" data-cat="' + esc(t.category) + '">' + esc(t.category) + '</span>' +
        '<span class="card-date">' + esc(fmtDate(t.createdAt)) + '</span></span>' +
        '<h3>' + esc(t.title) + '</h3>' +
        '<p>' + esc(t.content) + '</p>' +
        '<span class="card-foot"><span>' + esc(t.author ? '来自 ' + t.author : '匿名上报') + '</span>' +
        '<span class="more">看详情 →</span></span>' +
        '</button>';
    }).join('');
    // 点击卡片打开详情（用过滤后列表的下标定位）
    gridEl.querySelectorAll('.card').forEach(function (card) {
      card.addEventListener('click', function () {
        openDetail(list[Number(card.dataset.idx)]);
      });
    });
    $('stat-total').textContent = state.tips.length;
  }

  /* ---------- 详情弹窗 ---------- */
  function openDetail(tip) {
    if (!tip) return;
    $('detail-title').textContent = tip.title;
    $('detail-meta').innerHTML =
      '<span class="tag" data-cat="' + esc(tip.category) + '">' + esc(tip.category) + '</span>' +
      '<span>' + esc(tip.author ? '来自 ' + tip.author : '匿名上报') + '</span>' +
      '<span>' + esc(fmtDate(tip.createdAt)) + '</span>';
    $('detail-body').textContent = tip.content;
    var src = $('detail-source');
    if (tip.source) {
      src.innerHTML = '来源：' + (/^https?:\/\//.test(tip.source)
        ? '<a href="' + esc(tip.source) + '" target="_blank" rel="noopener noreferrer">' + esc(tip.source) + '</a>'
        : esc(tip.source));
    } else {
      src.textContent = '';
    }
    openModal('detail-mask');
  }

  /* ---------- 弹窗通用开关 ---------- */
  function openModal(id) {
    $(id).classList.add('open');
    document.body.style.overflow = 'hidden';
  }
  function closeModal(mask) {
    mask.classList.remove('open');
    document.body.style.overflow = '';
  }
  document.querySelectorAll('.modal-mask').forEach(function (mask) {
    // 点击遮罩空白处或带 data-close 的按钮关闭
    mask.addEventListener('click', function (e) {
      if (e.target === mask || e.target.closest('[data-close]')) closeModal(mask);
    });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-mask.open').forEach(closeModal);
    }
  });

  /* ---------- 数据加载（失败进演示模式） ---------- */
  function enterDemoMode() {
    state.demo = true;
    state.tips = window.LIFE_TIPS_DEMO || [];
    $('demo-banner').classList.add('show');
    renderGrid();
  }

  function loadTips() {
    if (!API_BASE) { enterDemoMode(); return; }
    fetch(API_BASE + '/api/tips')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        state.tips = (data && data.tips) || [];
        renderGrid();
      })
      .catch(function () { enterDemoMode(); });
  }

  /* ---------- 搜索（输入防抖） ---------- */
  var searchTimer = null;
  searchEl.addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.keyword = searchEl.value;
      renderGrid();
    }, 180);
  });

  /* ---------- 上报表单 ---------- */
  var categorySelect = $('f-category');
  categorySelect.innerHTML = CATEGORIES.map(function (c) {
    return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
  }).join('');

  // 顶栏与头图区两个上报入口共用同一弹窗
  $('open-submit').addEventListener('click', function () { openModal('submit-mask'); });
  $('open-submit-hero').addEventListener('click', function () { openModal('submit-mask'); });

  // Turnstile：配置了 sitekey 才加载官方脚本并渲染
  var turnstileToken = '';
  if (config.TURNSTILE_SITEKEY) {
    var script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onload = function () {
      window.turnstile.render('#turnstile-slot', {
        sitekey: config.TURNSTILE_SITEKEY,
        callback: function (token) { turnstileToken = token; },
        'expired-callback': function () { turnstileToken = ''; },
      });
    };
    document.head.appendChild(script);
  }

  function showSubmitMsg(text, ok) {
    var el = $('submit-msg');
    el.textContent = text;
    el.className = 'form-msg show ' + (ok ? 'ok' : 'err');
  }

  $('submit-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var payload = {
      category: categorySelect.value,
      title: $('f-title').value.trim(),
      content: $('f-content').value.trim(),
      source: $('f-source').value.trim(),
      author: $('f-author').value.trim(),
      turnstileToken: turnstileToken,
    };
    // 前端先做一轮校验，Worker 还会再校验一遍
    if (payload.title.length < 4) return showSubmitMsg('标题太短啦，至少写 4 个字。', false);
    if (payload.content.length < 10) return showSubmitMsg('内容再写具体一点，至少 10 个字。', false);
    if (state.demo || !API_BASE) {
      return showSubmitMsg('当前是演示模式，还不能真正上报。部署 Worker 并配置 API 地址后即可使用。', false);
    }
    if (config.TURNSTILE_SITEKEY && !turnstileToken) {
      return showSubmitMsg('请先完成人机验证。', false);
    }
    var btn = $('submit-btn');
    btn.disabled = true;
    btn.textContent = '提交中……';
    fetch(API_BASE + '/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error((res.data && res.data.error) || '提交失败，请稍后再试');
        showSubmitMsg('上报成功！审核通过后会展示在首页，感谢分享。', true);
        e.target.reset();
        turnstileToken = '';
        if (window.turnstile) window.turnstile.reset();
      })
      .catch(function (err) { showSubmitMsg(err.message || '提交失败，请稍后再试', false); })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = '提交审核';
      });
  });

  /* ---------- 启动 ---------- */
  renderChips();
  loadTips();
  // 支持 #submit 直达上报弹窗（方便分享链接）
  if (location.hash === '#submit') openModal('submit-mask');
})();
