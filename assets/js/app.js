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
      return '<button type="button" class="chip" data-cat="' + esc(c) +
        '" aria-pressed="false">' + esc(c) + '</button>';
    }).join('');
    chipsEl.querySelectorAll('.chip').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.category = btn.dataset.cat;
        syncChips();
        renderGrid();
      });
    });
    syncChips();
  }
  /* 原地更新选中态而非重渲染，避免键盘焦点丢失 */
  function syncChips() {
    chipsEl.querySelectorAll('.chip').forEach(function (btn) {
      var on = btn.dataset.cat === state.category;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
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
      return '<button type="button" class="card" data-idx="' + i + '" style="--i:' + Math.min(i, 8) + '">' +
        '<span class="card-top"><span class="tag" data-cat="' + esc(t.category) + '">' + esc(t.category) + '</span>' +
        '<span class="card-date">' + esc(fmtDate(t.createdAt)) + '</span></span>' +
        '<h3 aria-hidden="true">' + esc(t.title) + '</h3>' +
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
    // 结果计数：筛选/搜索时即时反馈，aria-live 播报
    var filtering = state.category !== '全部' || state.keyword.trim();
    $('result-count').textContent = filtering
      ? '找到 ' + list.length + ' 条' + (state.keyword.trim() ? '与「' + state.keyword.trim() + '」相关' : '')
      : '';
    // 空状态分场景：真没数据 vs 筛选无结果，文案与下一步不同
    if (list.length === 0) {
      var trulyEmpty = state.tips.length === 0;
      $('empty-title').textContent = trulyEmpty ? '还没有注脚' : '没有找到相关的内容';
      $('empty-desc').textContent = trulyEmpty
        ? '这里还空着，来上报第一条生活常识吧。'
        : '换个关键词试试，或者把你知道的报上来，让它出现在这里。';
      $('empty-clear').hidden = trulyEmpty;
    }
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

  /* ---------- 弹窗通用开关（含焦点管理） ---------- */
  var lastTrigger = null; // 打开弹窗前的焦点元素，关闭时恢复
  function openModal(id) {
    lastTrigger = document.activeElement;
    var mask = $(id);
    mask.classList.add('open');
    document.body.style.overflow = 'hidden';
    // 初始焦点进弹窗：优先第一个表单控件，否则关闭按钮
    var first = mask.querySelector('select, input, textarea') || mask.querySelector('.modal-close');
    if (first) first.focus();
  }
  function closeModal(mask) {
    mask.classList.remove('open');
    document.body.style.overflow = '';
    if (lastTrigger && lastTrigger.focus) lastTrigger.focus();
    lastTrigger = null;
  }
  /* Tab 焦点陷阱：弹窗打开时焦点不跑到背景页面 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Tab') return;
    var mask = document.querySelector('.modal-mask.open');
    if (!mask) return;
    var focusables = mask.querySelectorAll(
      'button:not([disabled]), input, select, textarea, a[href]');
    if (!focusables.length) return;
    var first = focusables[0];
    var last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  });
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
    $('search-clear').hidden = !searchEl.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.keyword = searchEl.value;
      renderGrid();
    }, 180);
  });
  $('search-clear').addEventListener('click', function () {
    searchEl.value = '';
    state.keyword = '';
    $('search-clear').hidden = true;
    renderGrid();
    searchEl.focus();
  });
  /* 空状态下一步：清空筛选 / 直接上报 */
  $('empty-clear').addEventListener('click', function () {
    searchEl.value = '';
    state.keyword = '';
    state.category = '全部';
    $('search-clear').hidden = true;
    syncChips();
    renderGrid();
  });
  $('empty-submit').addEventListener('click', function () { openModal('submit-mask'); });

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

  /* 字段就近错误：红框 + 字段下方提示 + aria-invalid，输入时自动清除 */
  function fieldError(id, text) {
    var input = $(id);
    var err = $(id + '-err');
    if (err) { err.textContent = text || ''; err.hidden = !text; }
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    return !text;
  }
  ['f-title', 'f-content'].forEach(function (id) {
    $(id).addEventListener('input', function () { fieldError(id, ''); });
  });
  $('f-content').addEventListener('input', function () {
    $('f-content-count').textContent = $('f-content').value.length + ' / 2000';
  });
  /* Toast 轻提示：提交成功等反馈不依赖弹窗内消息 */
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
    var titleOk = fieldError('f-title',
      payload.title.length < 4 ? '标题太短啦，至少写 4 个字。' : '');
    var contentOk = fieldError('f-content',
      payload.content.length < 10 ? '内容再写具体一点，至少 10 个字。' : '');
    if (!titleOk) return $('f-title').focus();
    if (!contentOk) return $('f-content').focus();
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
        e.target.reset();
        $('f-content-count').textContent = '0 / 2000';
        closeModal($('submit-mask'));
        toast('上报成功，审核通过后会展示在首页');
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
