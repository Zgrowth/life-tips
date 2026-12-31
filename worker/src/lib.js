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
export const CATEGORIES = ['饮食', '健康', '家居', '出行', '省钱', '安全', '其他'];

/** Issue body 的格式标记，解析时靠它识别本站条目。 */
const BODY_MARKER = '<!-- life-tips:v1 -->';

/**
 * 校验一条上报内容。
 * @param {object} input 原始输入 {category,title,content,source,author}
 * @returns {{ok:true, value:object} | {ok:false, error:string}}
 */
export function validateSubmission(input) {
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
export function buildIssueBody(tip) {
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
export function parseIssueBody(body) {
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
export function issueToTip(issue) {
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
export const DEFAULT_PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;

/**
 * 按分类 + 关键词过滤条目（服务端过滤，分页前先过滤再切片）。
 * @param {Array} tips 全量条目
 * @param {string} category 分类名，空字符串表示不限
 * @param {string} q 关键词（标题/内容/上报者包含匹配，不区分大小写）
 */
export function filterTips(tips, category, q) {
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
export function paginateTips(tips, page, pageSize) {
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
export function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a ?? ''));
  const eb = new TextEncoder().encode(String(b ?? ''));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}
