/**
 * index.js —— Cloudflare Worker 入口（life-tips-api）
 *
 * 角色：网站与 GitHub Issues 之间的小后端。
 * - GitHub Token 只存在 Worker secrets 里，访客接触不到；
 * - 上报匿名（可选 Turnstile 人机验证 + 频率限制），落为带 pending 标签的 Issue；
 * - 管理员密码登录后，可在网站后台通过 / 编辑 / 删除 / 下架；
 * - 已通过列表带 60 秒内存缓存，避免频繁打 GitHub API。
 *
 * 环境变量（wrangler.toml [vars]）：GITHUB_OWNER、GITHUB_REPO、ALLOWED_ORIGIN
 * Secrets（wrangler secret put）：GITHUB_TOKEN、ADMIN_PASSWORD、SESSION_SECRET，
 *                                 TURNSTILE_SECRET（可选，配了才校验人机验证）
 */
import {
  buildIssueBody,
  filterTips,
  issueToTip,
  paginateTips,
  signSession,
  timingSafeEqual,
  validateSubmission,
  verifySession,
} from './lib.js';

const LABEL_PENDING = 'pending';
const LABEL_APPROVED = 'approved';
const CACHE_TTL_MS = 60 * 1000; // 已通过列表缓存 60 秒

/* 模块级状态：Worker 实例存活期间有效（冷启动会重置，可接受） */
let tipsCache = { at: 0, tips: null };
const submitLog = new Map(); // IP -> 最近上报时间戳数组（频率限制）

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

/** 统一 JSON 响应；成功 {ok:true,...}，失败 {ok:false,error}。 */
function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders },
  });
}
const ok = (data, cors) => json({ ok: true, ...data }, 200, cors);
const fail = (error, status, cors) => json({ ok: false, error }, status, cors);

/** CORS：只允许配置的站点 origin（本地预览可把 ALLOWED_ORIGIN 设为 *）。 */
function corsHeaders(env, request) {
  const allowed = env.ALLOWED_ORIGIN || '*';
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = allowed === '*' ? '*' : (origin === allowed ? origin : allowed);
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** 调用 GitHub REST API 的小封装，统一带 Token 与版本头。 */
async function github(env, path, options = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'life-tips-worker',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${data.message || '请求失败'}`);
  }
  return data;
}

const repoPath = (env) => `/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`;

/** 拉取指定标签的全部 Issue（分页，最多 5 页 = 500 条，个人站足够）。 */
async function listIssuesByLabel(env, label) {
  const issues = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await github(
      env,
      `${repoPath(env)}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&page=${page}&sort=created&direction=desc`,
    );
    // Issues 接口会混入 PR，过滤掉
    issues.push(...batch.filter((i) => !i.pull_request));
    if (batch.length < 100) break;
  }
  return issues;
}

/** 管理员鉴权：校验 Authorization: Bearer <会话token>。 */
async function requireAdmin(env, request) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return verifySession(env.SESSION_SECRET, token);
}

/** 简单频率限制：同一 IP 每小时最多上报 10 条。 */
function rateLimited(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const recent = (submitLog.get(ip) || []).filter((t) => now - t < 3600 * 1000);
  if (recent.length >= 10) return true;
  recent.push(now);
  submitLog.set(ip, recent);
  return false;
}

/** Turnstile 校验：配了 TURNSTILE_SECRET 才启用。 */
async function verifyTurnstile(env, token, request) {
  if (!env.TURNSTILE_SECRET) return true;
  if (!token) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return data.success === true;
}

/* ------------------------------------------------------------------ */
/* 路由处理                                                            */
/* ------------------------------------------------------------------ */

/**
 * GET /api/tips?category=&q=&page=&pageSize= —— 已通过列表（带缓存）。
 * - 全量列表缓存 60 秒，过滤与分页都在内存里做，不逐页打 GitHub；
 * - 带 page 参数：分页返回 {tips,total,page,pageSize,hasMore}
 *   （pageSize 默认 30、上限 100，见 lib.js paginateTips）；
 * - 不带 page 参数：保持旧行为返回过滤后的全部条目（向后兼容旧前端），
 *   额外附带 total 字段，旧前端忽略即可。
 */
async function handleTips(env, url, cors) {
  const now = Date.now();
  if (!tipsCache.tips || now - tipsCache.at > CACHE_TTL_MS) {
    const issues = await listIssuesByLabel(env, LABEL_APPROVED);
    tipsCache = { at: now, tips: issues.map(issueToTip) };
  }
  const tips = filterTips(
    tipsCache.tips,
    url.searchParams.get('category') || '',
    url.searchParams.get('q') || '',
  );
  if (!url.searchParams.has('page')) {
    return ok({ tips, total: tips.length }, cors);
  }
  return ok(paginateTips(
    tips,
    url.searchParams.get('page'),
    url.searchParams.get('pageSize'),
  ), cors);
}

/** POST /api/submit —— 匿名上报，创建 pending Issue。 */
async function handleSubmit(env, request, cors) {
  if (rateLimited(request)) return fail('上报太频繁了，请稍后再试', 429, cors);
  const input = await request.json().catch(() => null);
  if (!input) return fail('请求格式不正确', 400, cors);
  const { ok: valid, value, error } = validateSubmission(input);
  if (!valid) return fail(error, 400, cors);
  if (!(await verifyTurnstile(env, input.turnstileToken, request))) {
    return fail('人机验证未通过', 400, cors);
  }
  const issue = await github(env, `${repoPath(env)}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title: value.title,
      body: buildIssueBody(value),
      labels: [LABEL_PENDING],
    }),
  });
  return ok({ id: issue.number }, cors);
}

/** POST /api/admin/login —— 密码校验，签发会话 token。 */
async function handleLogin(env, request, cors) {
  const input = await request.json().catch(() => ({}));
  if (!env.ADMIN_PASSWORD || !timingSafeEqual(input.password, env.ADMIN_PASSWORD)) {
    return fail('密码不正确', 401, cors);
  }
  const token = await signSession(env.SESSION_SECRET);
  return ok({ token }, cors);
}

/** GET /api/admin/issues?status=pending|approved —— 后台列表。 */
async function handleAdminIssues(env, url, cors) {
  const status = url.searchParams.get('status') === 'approved' ? LABEL_APPROVED : LABEL_PENDING;
  const issues = await listIssuesByLabel(env, status);
  return ok({ issues: issues.map(issueToTip) }, cors);
}

/** 给 Issue 增删标签的小工具。 */
async function setLabels(env, issueNumber, add, remove) {
  for (const label of remove) {
    await github(env, `${repoPath(env)}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`, {
      method: 'DELETE',
    }).catch(() => {}); // 标签本来就不在时 GitHub 返回 404，忽略
  }
  if (add.length) {
    await github(env, `${repoPath(env)}/issues/${issueNumber}/labels`, {
      method: 'POST',
      body: JSON.stringify({ labels: add }),
    });
  }
  tipsCache = { at: 0, tips: null }; // 状态变更后清缓存，首页立即生效
}

/**
 * 管理员写操作统一入口：
 * - approve：加 approved、去 pending
 * - unpublish：下架，加 pending、去 approved（回到待审核，可再次通过）
 * - delete：关闭 Issue 并移除两个标签。
 *   注意 GitHub REST API 无法真正删除 Issue，关闭后不会再出现在任何列表，
 *   效果等同删除；想彻底清除可在 GitHub 网页端手动删。
 * - edit：更新标题/正文，可选同时通过
 */
async function handleAdminAction(env, request, action, cors) {
  const input = await request.json().catch(() => ({}));
  const id = Number(input.id);
  if (!Number.isInteger(id) || id <= 0) return fail('缺少有效的条目 id', 400, cors);

  if (action === 'approve') {
    await setLabels(env, id, [LABEL_APPROVED], [LABEL_PENDING]);
  } else if (action === 'unpublish') {
    await setLabels(env, id, [LABEL_PENDING], [LABEL_APPROVED]);
  } else if (action === 'delete') {
    await setLabels(env, id, [], [LABEL_APPROVED, LABEL_PENDING]);
    await github(env, `${repoPath(env)}/issues/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
    });
  } else if (action === 'edit') {
    const { ok: valid, value, error } = validateSubmission(input);
    if (!valid) return fail(error, 400, cors);
    await github(env, `${repoPath(env)}/issues/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: value.title, body: buildIssueBody(value) }),
    });
    if (input.approve) await setLabels(env, id, [LABEL_APPROVED], [LABEL_PENDING]);
    else tipsCache = { at: 0, tips: null };
  }
  return ok({}, cors);
}

/* ------------------------------------------------------------------ */
/* Worker 入口                                                         */
/* ------------------------------------------------------------------ */
export default {
  async fetch(request, env) {
    const cors = corsHeaders(env, request);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';

    try {
      // 公开接口
      if (request.method === 'GET' && path === '/api/tips') {
        return await handleTips(env, url, cors);
      }
      if (request.method === 'POST' && path === '/api/submit') {
        return await handleSubmit(env, request, cors);
      }
      if (request.method === 'POST' && path === '/api/admin/login') {
        return await handleLogin(env, request, cors);
      }
      // 管理员接口（先鉴权）
      if (path.startsWith('/api/admin/')) {
        if (!(await requireAdmin(env, request))) return fail('未登录或登录已过期', 401, cors);
        if (request.method === 'GET' && path === '/api/admin/issues') {
          return await handleAdminIssues(env, url, cors);
        }
        const action = path.replace('/api/admin/', '');
        if (request.method === 'POST' && ['approve', 'edit', 'delete', 'unpublish'].includes(action)) {
          return await handleAdminAction(env, request, action, cors);
        }
      }
      if (path === '/' || path === '/api/health') return ok({ service: 'life-tips-api' }, cors);
      return fail('接口不存在', 404, cors);
    } catch (err) {
      // 不把内部错误细节暴露给访客，只返回友好提示（细节进 Worker 日志）
      console.error(err);
      return fail('服务暂时不可用，请稍后再试', 500, cors);
    }
  },
};
