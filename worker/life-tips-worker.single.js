// 生活的注脚 Worker 单文件版（lib+index 合并，粘贴到 Cloudflare 即可）
/**
 * lib.js —— Worker 纯函数库（不依赖 Cloudflare 运行时，可在 Node 里单测）
 *
 * 包含：
 * - 分类常量与上报内容校验
 * - Issue body 的结构化生成 / 解析（数据存 GitHub Issues 的关键格式）
 * - 列表过滤与分页（全量缓存后在内存里过滤/切片，不逐页打 GitHub）
 * - 管理员会话 token 的 HMAC 签发 / 校验（WebCrypto，Worker 与 Node 通用）
 */

/** 知识点分类（与前端保持一致）。 */
const CATEGORIES = ['饮食', '健康', '家居', '出行', '省钱', '安全', '其他'];

/** Issue body 的格式标记，解析时靠它识别本站条目。 */
const BODY_MARKER = '<!-- life-tips:v1 -->';

/**
 * 校验一条上报内容。
 * @param {object} input 原始输入 {category,title,content,source,author}
 * @returns {{ok:true, value:object} | {ok:false, error:string}}
 */
function validateSubmission(input) {
  const value = {
    category: String(input?.category ?? '').trim(),
    title: String(input?.title ?? '').trim(),
    content: String(input?.content ?? '').trim(),
    source: String(input?.source ?? '').trim(),
    author: String(input?.author ?? '').trim(),
  };
  if (!CATEGORIES.includes(value.category)) return { ok: false, error: '请选择有效分类' };
  if (value.title.length < 4 || value.title.length > 80) {
    return { ok: false, error: '标题需为 4~80 个字' };
  }
  if (value.content.length < 10 || value.content.length > 2000) {
    return { ok: false, error: '内容需为 10~2000 个字' };
  }
  if (value.source.length > 300) return { ok: false, error: '来源太长' };
  if (value.author.length > 24) return { ok: false, error: '昵称太长' };
  // 防止字段里混入换行破坏结构化格式
  value.source = value.source.replace(/\s*\n\s*/g, ' ');
  value.author = value.author.replace(/\s*\n\s*/g, ' ');
  value.title = value.title.replace(/\s*\n\s*/g, ' ');
  return { ok: true, value };
}

/**
 * 把一条知识点生成为 Issue body（结构化 Markdown）。
 * 格式固定，parseIssueBody 按此解析；标题即 Issue title，不重复写进 body。
 */
function buildIssueBody(tip) {
  return [
    BODY_MARKER,
    `**分类**: ${tip.category}`,
    `**来源**: ${tip.source || ''}`,
    `**上报者**: ${tip.author || ''}`,
    '',
    '---',
    '',
    tip.content,
    '',
  ].join('\n');
}

/**
 * 解析 Issue body 还原知识点字段。
 * 容错：没有标记/字段的旧格式 Issue，把全文当 content，分类归「其他」。
 */
function parseIssueBody(body) {
  const text = String(body ?? '');
  const field = (name) => {
    const m = text.match(new RegExp(`^\\*\\*${name}\\*\\*:\\s*(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  };
  const category = field('分类');
  // content 是分隔线 --- 之后的部分；没有分隔线则退化为去掉字段行后的全文
  const sepIndex = text.indexOf('\n---\n');
  let content;
  if (sepIndex !== -1) {
    content = text.slice(sepIndex + 5).trim();
  } else {
    content = text
      .replace(BODY_MARKER, '')
      .replace(/^\*\*(分类|来源|上报者)\*\*:.*$/gm, '')
      .trim();
  }
  return {
    category: CATEGORIES.includes(category) ? category : '其他',
    source: field('来源'),
    author: field('上报者'),
    content,
  };
}

/** 把 GitHub Issue 对象转换成前端使用的条目结构。 */
function issueToTip(issue) {
  const parsed = parseIssueBody(issue.body);
  return {
    id: issue.number,
    title: issue.title,
    category: parsed.category,
    content: parsed.content,
    source: parsed.source,
    author: parsed.author,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
  };
}

/* ------------------------------------------------------------------ */
/* 列表过滤与分页                                                      */
/* ------------------------------------------------------------------ */

/** 分页默认值与上限：每页默认 30 条，最多 100 条，防单次响应过大。 */
const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 100;

/**
 * 按分类 + 关键词过滤条目（服务端过滤，分页前先过滤再切片）。
 * @param {Array} tips 全量条目
 * @param {string} category 分类名，空字符串表示不限
 * @param {string} q 关键词（标题/内容/上报者包含匹配，不区分大小写）
 */
function filterTips(tips, category, q) {
  const keyword = String(q ?? '').trim().toLowerCase();
  return tips.filter((t) => {
    if (category && t.category !== category) return false;
    if (!keyword) return true;
    return `${t.title} ${t.content} ${t.author || ''}`.toLowerCase().includes(keyword);
  });
}

/**
 * 对已过滤的条目分页切片。
 * 参数容错：page 非法/小于 1 按第 1 页；pageSize 非法按默认 30，
 * 超过上限截到 100；页码超出范围返回空数组（hasMore 为 false）。
 * @returns {{tips:Array,total:number,page:number,pageSize:number,hasMore:boolean}}
 */
function paginateTips(tips, page, pageSize) {
  const p = Math.floor(Number(page));
  const size = Math.floor(Number(pageSize));
  const safePage = Number.isFinite(p) && p >= 1 ? p : 1;
  const safeSize = Number.isFinite(size) && size >= 1
    ? Math.min(size, MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE;
  const total = tips.length;
  const start = (safePage - 1) * safeSize;
  return {
    tips: tips.slice(start, start + safeSize),
    total,
    page: safePage,
    pageSize: safeSize,
    hasMore: start + safeSize < total,
  };
}

/* ------------------------------------------------------------------ */
/* 会话 token：base64url(payload).base64url(HMAC-SHA256(payload))      */
/* payload = { role:'admin', exp: 过期时间戳(秒) }                    */
/* ------------------------------------------------------------------ */

function base64urlEncode(bytes) {
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64urlDecode(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

/** 签发管理员会话 token，ttlSeconds 默认 7 天。 */
export async function signSession(secret, ttlSeconds = 7 * 24 * 3600) {
  const payload = { role: 'admin', exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const payloadPart = base64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadPart));
  return `${payloadPart}.${base64urlEncode(new Uint8Array(sig))}`;
}

/** 校验会话 token：签名正确且未过期才返回 true。 */
export async function verifySession(secret, token) {
  try {
    if (!secret || !token || typeof token !== 'string') return false;
    const [payloadPart, sigPart] = token.split('.');
    if (!payloadPart || !sigPart) return false;
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify(
      'HMAC', key, base64urlDecode(sigPart), new TextEncoder().encode(payloadPart),
    );
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(base64urlDecode(payloadPart)));
    return payload.role === 'admin' && payload.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

/** 常量时间字符串比较，避免密码校验的时序侧信道（长度不同直接返回 false）。 */
function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a ?? ''));
  const eb = new TextEncoder().encode(String(b ?? ''));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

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
