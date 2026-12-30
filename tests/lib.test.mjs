/**
 * lib.test.mjs —— Worker 纯函数单元测试
 * 运行：node --test tests/lib.test.mjs
 * 覆盖：Issue body 生成/解析往返、旧格式容错、上报校验、会话 token 签发/校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssueBody,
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
