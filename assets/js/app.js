/**
 * app.js —— 首页逻辑
 *
 * 职责：
 * 1. 分页拉取已通过的知识点（GET /api/tips?page=&pageSize=），
 *    首屏只加载第一页，滚动到底部自动追加下一页（懒加载）；
 *    请求失败或未配置 API 时进入演示模式（本地数据同样分页切片）；
 * 2. 分类筛选 + 关键词搜索（服务端过滤，切换时重置分页重新请求）；
 * 3. 卡片墙渲染与详情弹窗；
 * 4. 上报表单校验与提交（POST /api/submit），可选 Turnstile 人机验证。
 *
 * 兼容：Worker 未更新到分页版时接口返回全量数组，前端自动识别并
 * 在本地切片分页，用户重新部署 Worker 后无缝切回服务端分页。
 */
(function () {
  'use strict';

  /* ---------- 配置与常量 ---------- */
  var config = window.LIFE_TIPS_CONFIG || {};
  var API_BASE = (config.API_BASE || '').replace(/\/$/, '');
  var CATEGORIES = ['饮食', '健康', '家居', '出行', '省钱', '安全', '其他'];
  var PAGE_SIZE = 30; // 每页条数：首屏只渲染这么多，滚动再追加

  /* ---------- 状态 ---------- */
  var state = {
    tips: [],          // 已加载并渲染的条目（分页累积）
    total: 0,          // 当前筛选条件下的总条数（服务端返回）
    grandTotal: null,  // 无筛选时的总条数（hero 统计，未知时为 null）
    page: 0,           // 已加载到的页码（0 = 还没加载）
    hasMore: false,    // 是否还有下一页
    loading: false,    // 是否正在请求某一页（防重复触发）
    category: '全部',   // 当前分类筛选
    keyword: '',       // 当前搜索关键词
    demo: false,       // 是否演示模式
    demoTips: [],      // 演示模式全量示例（本地过滤+切片）
    legacyTips: null,  // 旧版 Worker 返回的全量结果（本地切片，兼容用）
    requestSeq: 0,     // 请求序号：筛选切换后丢弃过期响应
  };

  /* ---------- DOM 引用 ---------- */
  var $ = function (id) { return document.getElementById(id); };
  var gridEl = $('tips-grid');
  var loadingEl = $('loading-state');
  var emptyEl = $('empty-state');
  var chipsEl = $('category-chips');
  var searchEl = $('search-input');
  var loadMoreEl = $('load-more');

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
        if (state.category === btn.dataset.cat) return;
        state.category = btn.dataset.cat;
        syncChips();
        resetAndLoad(); // 筛选变化：重置分页，按新条件重新请求第一页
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

  /* ---------- 卡片墙（分页追加渲染） ---------- */
  /* 本地过滤：演示模式与旧版 Worker 兼容时用（逻辑与服务端一致） */
  function filterLocal(list) {
    var kw = state.keyword.trim().toLowerCase();
    return list.filter(function (t) {
      if (state.category !== '全部' && t.category !== state.category) return false;
      if (!kw) return true;
      return (t.title + ' ' + t.content + ' ' + (t.author || '')).toLowerCase().indexOf(kw) !== -1;
    });
  }

  function cardHtml(t, batchIdx, globalIdx) {
    return '<button type="button" class="card" data-idx="' + globalIdx +
      '" style="--i:' + Math.min(batchIdx, 8) + '">' +
      '<span class="card-top"><span class="tag" data-cat="' + esc(t.category) + '">' + esc(t.category) + '</span>' +
      '<span class="card-date">' + esc(fmtDate(t.createdAt)) + '</span></span>' +
      '<h3 aria-hidden="true">' + esc(t.title) + '</h3>' +
      '<p>' + esc(t.content) + '</p>' +
      '<span class="card-foot"><span>' + esc(t.author ? '来自 ' + t.author : '匿名上报') + '</span>' +
      '<span class="more">看详情 →</span></span>' +
      '</button>';
  }

  /* 把一页条目追加到卡片墙末尾（不重渲染已有卡片，滚动位置与焦点不受影响） */
  function appendCards(pageTips) {
    var startIdx = state.tips.length;
    gridEl.insertAdjacentHTML('beforeend', pageTips.map(function (t, i) {
      return cardHtml(t, i, startIdx + i);
    }).join(''));
    state.tips = state.tips.concat(pageTips);
    // 只给新卡片绑点击（用累积列表的下标定位详情）
    gridEl.querySelectorAll('.card:not([data-bound])').forEach(function (card) {
      card.dataset.bound = '1';
      card.addEventListener('click', function () {
        openDetail(state.tips[Number(card.dataset.idx)]);
      });
    });
  }

  /* 同步计数、空状态与哨兵区三态（加载中/到底/重试） */
  function syncListUI() {
    var filtering = state.category !== '全部' || state.keyword.trim();
    // hero 统计显示无筛选总量；筛选时 total 是命中数，不能覆盖
    if (state.grandTotal !== null) $('stat-total').textContent = state.grandTotal;
    $('result-count').textContent = filtering && state.page > 0
      ? '找到 ' + state.total + ' 条' + (state.keyword.trim() ? '与「' + state.keyword.trim() + '」相关' : '')
      : '';
    var isEmpty = !state.loading && state.total === 0 && state.page > 0;
    emptyEl.hidden = !isEmpty;
    gridEl.hidden = state.tips.length === 0;
    if (isEmpty) {
      // 空状态分场景：真没数据 vs 筛选无结果，文案与下一步不同
      var trulyEmpty = !filtering;
      $('empty-title').textContent = trulyEmpty ? '还没有注脚' : '没有找到相关的内容';
      $('empty-desc').textContent = trulyEmpty
        ? '这里还空着，来上报第一条生活常识吧。'
        : '换个关键词试试，或者把你知道的报上来，让它出现在这里。';
      $('empty-clear').hidden = trulyEmpty;
    }
    // 哨兵区四态：加载中 / 下滑提示（有下一页）/ 到底 / 失败重试。
    // 有下一页时哨兵必须留在布局里，IntersectionObserver 才能观察到它
    var showLoading = state.loading && state.page > 0;
    var showHint = !state.loading && state.hasMore;
    var showEnd = !state.loading && !state.hasMore && state.total > PAGE_SIZE;
    $('load-more-loading').hidden = !showLoading;
    $('load-more-hint').hidden = !showHint;
    $('load-more-end').hidden = !showEnd;
    if (showLoading || showHint || showEnd) $('load-more-retry').hidden = true;
    loadMoreEl.hidden = !(showLoading || showHint || showEnd || !$('load-more-retry').hidden);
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

  /* ---------- 数据加载：分页请求 + 滚动懒加载 ---------- */
  function enterDemoMode() {
    state.demo = true;
    state.demoTips = window.LIFE_TIPS_DEMO || [];
    state.grandTotal = state.demoTips.length;
    $('demo-banner').classList.add('show');
  }

  /* 本地分页切片（演示模式 / 旧版 Worker 全量结果共用） */
  function localPage(all, page) {
    var start = (page - 1) * PAGE_SIZE;
    return {
      tips: all.slice(start, start + PAGE_SIZE),
      total: all.length,
      page: page,
      pageSize: PAGE_SIZE,
      hasMore: start + PAGE_SIZE < all.length,
    };
  }

  /**
   * 请求某一页，统一返回 {tips,total,page,pageSize,hasMore}。
   * 三种数据源：演示模式本地切片、服务端分页、旧版 Worker 全量兼容。
   */
  function fetchPage(page) {
    if (state.demo) {
      return Promise.resolve(localPage(filterLocal(state.demoTips), page));
    }
    if (state.legacyTips) {
      return Promise.resolve(localPage(state.legacyTips, page));
    }
    var params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (state.category !== '全部') params.set('category', state.category);
    if (state.keyword.trim()) params.set('q', state.keyword.trim());
    return fetch(API_BASE + '/api/tips?' + params.toString())
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data && typeof data.total === 'number' && typeof data.hasMore === 'boolean') {
          return data; // 新版 Worker：服务端已过滤+分页
        }
        // 旧版 Worker 忽略分页参数、返回过滤后全量：缓存下来本地切片，
        // 后续页不再重复请求；用户更新 Worker 后自动走服务端分页
        state.legacyTips = (data && data.tips) || [];
        return localPage(state.legacyTips, page);
      });
  }

  /* 加载指定页并追加渲染；失败时首屏进演示模式、后续页给重试入口 */
  function loadPage(page) {
    if (state.loading) return;
    state.loading = true;
    var seq = state.requestSeq;
    syncListUI();
    return fetchPage(page)
      .then(function (data) {
        if (seq !== state.requestSeq) return; // 筛选已切换，过期响应丢弃
        state.page = data.page;
        state.total = data.total;
        state.hasMore = data.hasMore;
        if (state.category === '全部' && !state.keyword.trim()) {
          state.grandTotal = data.total;
        }
        appendCards(data.tips || []);
      })
      .catch(function () {
        if (seq !== state.requestSeq) return;
        if (page === 1 && !state.demo) {
          // 首屏请求失败：进演示模式并按当前筛选展示示例数据
          enterDemoMode();
          state.loading = false;
          return loadPage(1);
        }
        // 加载更多失败：保留已有卡片，哨兵区变重试按钮
        $('load-more-retry').hidden = false;
        loadMoreEl.hidden = false;
        $('load-more-loading').hidden = true;
      })
      .finally(function () {
        if (seq !== state.requestSeq) return;
        state.loading = false;
        loadingEl.hidden = true; // 首屏骨架屏在第一页落定后撤下
        syncListUI();
        maybeLoadMore(); // 内容太短没撑满屏幕时，继续自动补下一页
      });
  }

  /* 筛选/搜索变化：清空已渲染卡片，从第一页重新请求（显示骨架屏） */
  function resetAndLoad() {
    state.requestSeq += 1;
    state.tips = [];
    state.total = 0;
    state.page = 0;
    state.hasMore = false;
    state.loading = false;
    state.legacyTips = null; // 旧版兼容缓存随筛选条件失效
    gridEl.innerHTML = '';
    gridEl.hidden = true;
    emptyEl.hidden = true;
    $('load-more-retry').hidden = true;
    loadMoreEl.hidden = true;
    loadingEl.hidden = false;
    loadPage(1);
  }

  /* 哨兵进入视口附近且还有下一页时，自动加载 */
  function maybeLoadMore() {
    if (state.loading || !state.hasMore || state.page === 0) return;
    var rect = loadMoreEl.getBoundingClientRect();
    if (rect.top < window.innerHeight + 400) loadPage(state.page + 1);
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting; })) maybeLoadMore();
    }, { rootMargin: '400px 0px' }).observe(loadMoreEl);
  }
  /* 重试按钮（加载失败时出现；无 IntersectionObserver 的老浏览器也靠它手动加载） */
  $('load-more-retry').addEventListener('click', function () {
    $('load-more-retry').hidden = true;
    loadPage(state.page + 1);
  });

  /* ---------- 搜索（输入防抖） ---------- */
  var searchTimer = null;
  searchEl.addEventListener('input', function () {
    $('search-clear').hidden = !searchEl.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      if (state.keyword === searchEl.value) return;
      state.keyword = searchEl.value;
      resetAndLoad(); // 关键词变化：重置分页，服务端重新过滤
    }, 180);
  });
  $('search-clear').addEventListener('click', function () {
    searchEl.value = '';
    state.keyword = '';
    $('search-clear').hidden = true;
    resetAndLoad();
    searchEl.focus();
  });
  /* 空状态下一步：清空筛选 / 直接上报 */
  $('empty-clear').addEventListener('click', function () {
    searchEl.value = '';
    state.keyword = '';
    state.category = '全部';
    $('search-clear').hidden = true;
    syncChips();
    resetAndLoad();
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
  if (!API_BASE) enterDemoMode();
  resetAndLoad(); // 首屏只请求第一页，其余滚动懒加载
  // 支持 #submit 直达上报弹窗（方便分享链接）
  if (location.hash === '#submit') openModal('submit-mask');
})();
