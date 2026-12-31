/**
 * config.js —— 站点集中配置
 *
 * 部署后只需要改这里：
 * - API_BASE：Cloudflare Worker 的地址，如 "https://life-tips-api.xxx.workers.dev"
 *   留空时站点进入演示模式（展示内置示例数据），方便本地预览。
 * - TURNSTILE_SITEKEY：Cloudflare Turnstile 的 sitekey，留空则不启用人机验证。
 */
window.LIFE_TIPS_CONFIG = {
  API_BASE: 'https://life.zgrowth.kdns.fr',
  TURNSTILE_SITEKEY: '',
  SITE_NAME: '生活的注脚',
  SITE_TAGLINE: '给日常，加一行注脚',
};
