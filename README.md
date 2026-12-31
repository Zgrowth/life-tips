# 生活的注脚 · life-tips

日常生活常识与有用知识点网站。所有人都可以上报，管理员审核通过后才展示。
前端托管在 GitHub Pages，数据存在 GitHub Issues，中间用一个免费的
Cloudflare Worker 做小后端（保管 Token、做鉴权和防刷）。

## 架构

```
访客浏览器 ──► GitHub Pages 静态站（index.html / admin.html）
                    │  fetch API
                    ▼
              Cloudflare Worker（life-tips-api）
                    │  GitHub REST API（Token 只存在 Worker secrets）
                    ▼
              GitHub 仓库 Issues（每条知识点一条 Issue）
                pending 标签 = 待审核    approved 标签 = 已通过并展示
```

- **上报**：访客填表单 → Worker 校验（长度、频率、可选 Turnstile）→ 创建带 `pending` 标签的 Issue，不展示。
- **审批**：管理员直接访问网站 `/admin.html`（页面上不展示入口）密码登录 → 通过 / 编辑 / 删除 / 下架，Worker 改 Issue 标签与内容。
- **展示**：首页分页拉已通过列表（每页 30 条，滚动懒加载；Worker 全量缓存 60 秒后在内存过滤分页），审批后刷新即生效。`GET /api/tips` 带 `page`/`pageSize` 参数返回分页结构，不带则返回全部（兼容旧前端）。
- **演示模式**：`config.js` 里 `API_BASE` 留空或 API 请求失败时，首页展示内置示例数据，方便本地预览。

## 目录结构

```
life-tips/
├── index.html            # 首页：浏览 / 搜索 / 分类 / 上报
├── admin.html            # 管理后台：登录 / 审核
├── config.js             # 站点配置（API 地址、Turnstile sitekey）
├── assets/
│   ├── css/main.css      # 全站样式（MiniMax 设计系统，响应式 + 深色模式）
│   └── js/
│       ├── app.js        # 首页逻辑
│       ├── admin.js      # 后台逻辑
│       └── demo-data.js  # 演示模式示例数据
├── worker/
│   ├── wrangler.toml     # Worker 配置
│   └── src/
│       ├── index.js      # Worker 入口与路由
│       └── lib.js        # 纯函数（Issue 格式、校验、会话 token），可单测
└── tests/lib.test.mjs    # Node 单元测试：node --test tests/lib.test.mjs
```

## 本地预览

```bash
# 任意静态服务器均可，例如：
python3 -m http.server 8000
# 打开 http://localhost:8000 （演示模式，含示例数据）
# 后台演示：http://localhost:8000/admin.html
```

跑测试：`node --test tests/lib.test.mjs`

## 部署步骤

### 1. 建 GitHub 仓库并开启 Pages

1. 新建公开仓库 `life-tips`，推送本项目代码到 `master`。
2. 仓库 Settings → Pages → Deploy from a branch → `master` / `(root)`。
3. 仓库 Issues → Labels，新建两个标签：`pending`（待审核）、`approved`（已通过）。

### 2. 创建细粒度 GitHub Token

GitHub 头像 → Settings → Developer settings → Fine-grained tokens：

- Repository access：只选 `life-tips` 一个仓库；
- Permissions：只给 **Issues: Read and write**，其余全部 No access；
- 过期时间按需选，记下 Token（只显示一次）。

### 3. 部署 Cloudflare Worker

1. 注册免费 Cloudflare 账号，本地安装 wrangler：`npm i -g wrangler`，然后 `wrangler login`。
2. 检查 `worker/wrangler.toml` 里的 `GITHUB_OWNER` / `GITHUB_REPO` / `ALLOWED_ORIGIN`。
3. 设置 secrets（在 `worker/` 目录执行）：

   ```bash
   npx wrangler secret put GITHUB_TOKEN      # 上一步的细粒度 Token
   npx wrangler secret put ADMIN_PASSWORD    # 管理后台密码，自己定
   npx wrangler secret put SESSION_SECRET    # 任意一串长随机字符
   # 可选：启用 Turnstile 人机验证时再设置
   npx wrangler secret put TURNSTILE_SECRET
   ```

4. 部署：`npx wrangler deploy`，记下输出的 Worker 地址
   （形如 `https://life-tips-api.<你的子域>.workers.dev`）。

### 4. 把前端连上 Worker

编辑根目录 `config.js`：

```js
window.LIFE_TIPS_CONFIG = {
  API_BASE: 'https://life-tips-api.<你的子域>.workers.dev',
  TURNSTILE_SITEKEY: '', // 启用 Turnstile 时填 sitekey
  ...
};
```

提交推送后，GitHub Pages 更新即上线。

### 5.（可选）启用 Turnstile 人机验证

Cloudflare 控制台 → Turnstile → 添加站点（域名填 `zgrowth.github.io`），
拿到 sitekey 填进 `config.js`，secret 用 `wrangler secret put TURNSTILE_SECRET` 设置。
两边都配了才生效，只配一边不会拦截上报。

## 日常审批

打开 `https://zgrowth.github.io/life-tips/admin.html`，输入管理员密码：

- **待审核**：通过 / 编辑 / 删除；
- **已通过**：编辑 / 下架（回到待审核）/ 删除。

说明：GitHub REST API 无法真正删除 Issue，后台的「删除」是关闭 Issue 并移除标签，
效果等同删除、不再展示；想彻底清除可在 GitHub 网页端手动删除该 Issue。

## 安全说明

- GitHub Token 只存在 Worker secrets，前端代码里没有任何密钥；
- Token 细粒度授权到单个仓库的 Issues 权限，即使泄露影响也有限；
- 上报有长度校验、IP 频率限制（每小时 10 条）和可选 Turnstile；
- 管理员密码用常量时间比较，会话 token 为 HMAC 签名、7 天过期；
- CORS 只允许 `ALLOWED_ORIGIN` 配置的站点调用 API。

## 已知取舍

- 列表已分页+懒加载，几千条量级没问题；Worker 单次最多从 GitHub 拉 500 条已通过 Issue（5 页），超过后需再扩（或迁 D1）；
- 暂不支持直接上传图片，来源字段可填图片/文章链接；
- Worker 免费额度每天 10 万次请求，个人站足够。
