import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const admin = readFileSync(new URL('../../web/src/views/AdminView.vue', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../../web/src/views/SettingsView.vue', import.meta.url), 'utf8');

function assertSummaryCaution(note) {
  assert.match(note, /AI 摘要仅供参考/);
  assert.match(note, /不要用摘要验证发件人身份，也不要据此确认付款、授权等操作/);
}

test('AI settings disclose data shared before enabling email summaries', () => {
  const note = admin.match(/<h2>OpenAI 兼容助手<\/h2>[^]*?<div class="alert ai-disclosure">([^]*?)<\/div>\s*<label[^]*?v-model="aiSettings\.enabled"/)?.[1];
  assert.ok(note, 'expected a visible notice before the AI enable switch');
  assertSummaryCaution(note);
  assert.match(note, /Base URL 指定的 AI 服务/);
  assert.match(note, /发件地址[^]*?收件地址[^]*?主题（最多 500 字符）[^]*?收件时间[^]*?正文文本（最多 14,000 字符，可能由 HTML 转成文本）/);
  assert.match(note, /正文可能包含验证码[^]*?不发送附件文件、图片文件或原始邮件/);
  assert.match(note, /模型名称和系统提示词，并用 API Key 认证/);
  assert.match(note, /读取模型列表只用 API Key 认证；测试连接还会发送模型名称和固定测试文字。这两个操作都不发送邮件内容/);
});

test('Telegram auto-summary settings point to the shared data scope', () => {
  const hint = admin.match(/<strong>超长邮件自动用 AI 总结<\/strong><small>([^]*?)<\/small><\/span><input v-model="telegram\.autoSummarizeLongMail"/)?.[1];
  assert.ok(hint);
  assert.match(hint, /超出通知长度的邮件[^]*?配置的 AI 服务/);
  assert.match(hint, /共享数据范围见「系统设置 → OpenAI 兼容助手」/);
  assert.match(hint, /AI 未启用或总结失败时显示正文开头/);
});

test('Telegram users see the summary caution next to the /ai command guide', () => {
  const note = settings.match(/<h2>Telegram 邮件助手<\/h2>[^]*?<div class="alert ai-summary-note">([^]*?)<\/div>\s*<ul class="bot-command-grid"[^>]*>[^]*?<code>\/ai<\/code>/)?.[1];
  assert.ok(note, 'expected a visible notice before the Telegram command list');
  assertSummaryCaution(note);
  assert.match(note, /查看原邮件，并通过可信渠道独立核实/);
});
