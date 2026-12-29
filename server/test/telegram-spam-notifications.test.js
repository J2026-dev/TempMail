import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/db.js';
import { encryptSecret } from '../src/security.js';
import { TelegramService } from '../src/telegram.js';

for (const folder of ['inbox', 'spam']) {
  test(`Telegram sends ${folder} mail to linked and global chats with stored risk metadata`, async t => {
    const item = { id: 'message-id', mailboxId: 'mailbox-id', folder };
    const token = '123:test-only';
    const settings = { telegram_enabled: [true, 'rev-1'], telegram_token_enc: [encryptSecret(token), 'rev-1'],
      telegram_global_chat_id: ['global-chat', 'rev-1'] };
    let loadedMessage = false;
    t.mock.method(pool, 'query', async (sql, args) => {
      if (sql.includes('FROM telegram_links')) {
        assert.deepEqual(args, [item.mailboxId]);
        assert.match(sql, /l\.verified_binding AND l\.notify_enabled=true/);
        assert.match(sql, /FROM settings/);
        return { rows: [{ links: [['linked-chat', 'link-1', 'rev-1'], ['global-chat', 'link-2', 'rev-1']], settings }] };
      }
      assert.match(sql, /FROM messages msg JOIN mailboxes/);
      assert.match(sql, /msg.folder,msg.security_tags,msg.spam_score/);
      assert.deepEqual(args, [item.id, item.mailboxId]);
      loadedMessage = true;
      return { rows: [{ id: item.id, folder, security_tags: folder === 'spam' ? ['DMARC_POLICY_REJECT', 'ADVANCE_FEE_SCAM'] : [],
        spam_score: folder === 'spam' ? 15 : 0, subject: 'Payment <request>', from_address: 'sender@example.com',
        from_name: 'Sender', address: 'inbox@example.net', text_body: 'Please review this message.', html_body: '' }] };
    });
    const bot = new TelegramService();
    bot.token = token;
    const sent = [];
    t.mock.method(bot, 'api', async (method, payload) => {
      assert.equal(method, 'sendMessage');
      sent.push(payload);
      return { message_id: sent.length };
    });
    const imageJobs = [];
    t.mock.method(bot, 'queueMailImages', job => imageJobs.push(job));

    // The delivery event carries no risk tags: notification must reload the stored verdict.
    await bot.notifyNewMessage(item);
    assert.equal(loadedMessage, true);
    assert.deepEqual(sent.map(message => message.chat_id), ['linked-chat', 'global-chat']);
    for (const message of sent) {
      assert.equal(message.parse_mode, 'HTML');
      assert.equal(message.disable_web_page_preview, true);
      assert.match(message.text, /Please review this message/);
      assert.match(message.text, /Payment &lt;request&gt;/);
      if (folder === 'spam') {
        assert.match(message.text, /垃圾邮件/);
        assert.match(message.text, /已接收并归入垃圾箱/);
        assert.match(message.text, /DMARC_POLICY_REJECT/);
        assert.match(message.text, /ADVANCE_FEE_SCAM/);
      } else {
        assert.doesNotMatch(message.text, /垃圾邮件|风险标签/);
      }
    }
    assert.equal(imageJobs.length, 1);
    const [job] = imageJobs;
    assert.equal(job.messageId, item.id);
    assert.equal(job.mailboxId, item.mailboxId);
    assert.deepEqual(job.urls, []);
    assert.deepEqual(job.targets.map(({ chatId, replyTo }) => [chatId, replyTo]), [['linked-chat', 1], ['global-chat', 2]]);
  });
}
