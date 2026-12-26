import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/db.js';
import { TelegramService } from '../src/telegram.js';

for (const folder of ['inbox', 'spam']) {
  test(`Telegram sends ${folder} mail to linked and global chats with stored risk metadata`, async t => {
    const item = { id: 'message-id', mailboxId: 'mailbox-id', folder };
    const settings = { telegram_enabled: true, telegram_global_chat_id: 'global-chat',
      telegram_auto_summarize_long_mail: false, telegram_forward_remote_images: false, ai_enabled: false };
    let loadedMessage = false;
    t.mock.method(pool, 'query', async (sql, args) => {
      if (sql.includes('SELECT 1 FROM mailboxes')) return { rows: [{}] };
      if (sql.includes('FROM telegram_links')) {
        assert.deepEqual(args, [item.mailboxId]);
        assert.match(sql, /notify_enabled=true/);
        return { rows: [{ telegram_user_id: 'linked-chat' }, { telegram_user_id: 'global-chat' }] };
      }
      if (sql.includes('FROM settings')) return { rows: Object.entries(settings).map(([key, value]) => ({ key, value })) };
      assert.match(sql, /FROM messages msg JOIN mailboxes/);
      assert.match(sql, /msg.folder,msg.security_tags,msg.spam_score/);
      assert.deepEqual(args, [item.id, item.mailboxId]);
      loadedMessage = true;
      return { rows: [{ id: item.id, folder, security_tags: folder === 'spam' ? ['DMARC_POLICY_REJECT', 'ADVANCE_FEE_SCAM'] : [],
        spam_score: folder === 'spam' ? 15 : 0, subject: 'Payment <request>', from_address: 'sender@example.com',
        from_name: 'Sender', address: 'inbox@example.net', text_body: 'Please review this message.', html_body: '' }] };
    });
    const bot = new TelegramService();
    bot.token = 'test-only-token';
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
    assert.deepEqual(imageJobs, [{ messageId: item.id, mailboxId: item.mailboxId,
      targets: [['linked-chat', 1], ['global-chat', 2]], urls: [] }]);
  });
}
