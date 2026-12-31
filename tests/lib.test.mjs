/**
 * lib.test.mjs —— Worker 纯函数单元测试
 * 运行：node --test tests/lib.test.mjs
 * 覆盖：Issue body 生成/解析往返、旧格式容错、上报校验、
 * 列表过滤与分页、会话 token 签发/校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssueBody,
  filterTips,
  paginateTips,
  parseIssueBody,
  signSession,
  validateSubmission,
  verifySession,
} from '../worker/src/lib.js';

test('Issue body 生成后能完整解析回来', () => {
  const tip = {
    category: '饮食',
    title: '鸡蛋别用水洗了再放冰箱',
    content: '蛋壳有保护膜，水洗会破坏。\n第二行内容也要保留。',
    source: 'https://example.com/egg',
    author: '小满',
  };
  const parsed = parseIssueBody(buildIssueBody(tip));
  assert.equal(parsed.category, '饮食');
  assert.equal(parsed.source, 'https://example.com/egg');
  assert.equal(parsed.author, '小满');
  assert.equal(parsed.content, tip.content);
});

test('旧格式 Issue（无结构化字段）解析容错', () => {
  const parsed = parseIssueBody('这是一条老内容，没有任何字段。');
  assert.equal(parsed.category, '其他');
  assert.equal(parsed.content, '这是一条老内容，没有任何字段。');
  assert.equal(parsed.author, '');
});

test('上报校验：合法输入通过并清理换行', () => {
  const r = validateSubmission({
    category: '健康', title: '午睡\n20分钟', content: '午睡二十分钟刚刚好，不多不少。',
    source: '', author: '阿哲',
  });
  assert.equal(r.ok, true);
  assert.equal(r.value.title, '午睡 20分钟');
});

test('上报校验：非法分类与过短内容被拒绝', () => {
  assert.equal(validateSubmission({ category: '不存在', title: '标题标题', content: '内容内容内容内容' }).ok, false);
  assert.equal(validateSubmission({ category: '健康', title: '短', content: '内容内容内容内容' }).ok, false);
  assert.equal(validateSubmission({ category: '健康', title: '标题标题', content: '太短' }).ok, false);
});

test('列表过滤：分类与关键词可组合，关键词不区分大小写', () => {
  const tips = [
    { category: '饮食', title: '鸡蛋保存', content: '放冰箱', author: '小满' },
    { category: '健康', title: '久坐提醒', content: '起来活动', author: 'Egg' },
    { category: '饮食', title: '洋葱切法', content: '先冷藏', author: '阿哲' },
  ];
  assert.equal(filterTips(tips, '', '').length, 3);
  assert.equal(filterTips(tips, '饮食', '').length, 2);
  assert.equal(filterTips(tips, '', 'egg').length, 1); // 命中上报者
  assert.equal(filterTips(tips, '饮食', '冷藏').length, 1); // 分类+关键词
  assert.equal(filterTips(tips, '健康', '冷藏').length, 0);
});

test('分页：95 条按每页 30 切分，hasMore 与 total 正确', () => {
  const tips = Array.from({ length: 95 }, (_, i) => ({ id: i + 1 }));
  const p1 = paginateTips(tips, 1, 30);
  assert.equal(p1.tips.length, 30);
  assert.equal(p1.tips[0].id, 1);
  assert.equal(p1.total, 95);
  assert.equal(p1.hasMore, true);
  const p4 = paginateTips(tips, 4, 30);
  assert.equal(p4.tips.length, 5);
  assert.equal(p4.tips[0].id, 91);
  assert.equal(p4.hasMore, false);
  // 恰好整除时最后一页 hasMore 为 false
  assert.equal(paginateTips(tips.slice(0, 60), 2, 30).hasMore, false);
});

test('分页：参数容错（非法页码/页大小、超上限、越界页）', () => {
  const tips = Array.from({ length: 250 }, (_, i) => ({ id: i + 1 }));
  assert.equal(paginateTips(tips, 'abc', 'xyz').page, 1); // 非法按第 1 页
  assert.equal(paginateTips(tips, 0, 0).pageSize, 30); // 非法页大小按默认 30
  assert.equal(paginateTips(tips, -3, -1).page, 1);
  assert.equal(paginateTips(tips, 1, 500).pageSize, 100); // 超上限截到 100
  assert.equal(paginateTips(tips, 1, 500).tips.length, 100);
  assert.equal(paginateTips(tips, 2.9, 30.7).page, 2); // 小数向下取整
  const beyond = paginateTips(tips, 99, 30);
  assert.equal(beyond.tips.length, 0);
  assert.equal(beyond.total, 250);
  assert.equal(beyond.hasMore, false);
  assert.equal(paginateTips([], 1, 30).hasMore, false);
});

test('会话 token：签发后可校验，篡改或错密钥被拒绝', async () => {
  const token = await signSession('test-secret', 3600);
  assert.equal(await verifySession('test-secret', token), true);
  assert.equal(await verifySession('wrong-secret', token), false);
  assert.equal(await verifySession('test-secret', token + 'x'), false);
  assert.equal(await verifySession('test-secret', 'not-a-token'), false);
});

test('会话 token：过期后校验失败', async () => {
  const token = await signSession('test-secret', -10); // 已过期
  assert.equal(await verifySession('test-secret', token), false);
});
