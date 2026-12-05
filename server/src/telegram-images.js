import crypto from 'node:crypto';
import { inlineImageType } from './mail/html.js';
import { fetchRemoteMailImage, rasterImageType } from './mail/remote-images.js';

export const TELEGRAM_IMAGE_LIMIT = 8;
export const TELEGRAM_REMOTE_CANDIDATE_LIMIT = 16;
export const TELEGRAM_IMAGE_BYTES = 5 * 1024 * 1024;
const TELEGRAM_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/x-icon': 'ico' };

export function selectTelegramImages(items) {
  const files = [];
  const seen = new Set();
  let bytes = 0;
  for (const item of items) {
    if (files.length >= TELEGRAM_IMAGE_LIMIT) break;
    const data = item.data;
    if (!Buffer.isBuffer(data) || !data.length || data.length > TELEGRAM_IMAGE_BYTES || bytes + data.length > TELEGRAM_TOTAL_IMAGE_BYTES) continue;
    if (item.content_type && !inlineImageType(item.content_type)) continue;
    const type = rasterImageType(data);
    if (!type) continue;
    const digest = crypto.createHash('sha256').update(data).digest('hex');
    if (seen.has(digest)) continue;
    seen.add(digest);
    const label = String(item.filename || '').replace(/[\u0000-\u001f\u007f\\/";]/g, '_').replace(/\.[^.]{1,10}$/, '').trim().slice(0, 100);
    files.push({ data, type, filename: `${label || `image-${files.length + 1}`}.${extensions[type]}` });
    bytes += data.length;
  }
  return files;
}

export async function collectTelegramImageFiles(attachments, urls, fetchImage = fetchRemoteMailImage) {
  let files = selectTelegramImages(attachments);
  const candidates = [...new Set(urls)].slice(0, TELEGRAM_REMOTE_CANDIDATE_LIMIT);
  for (let index = 0; index < candidates.length && files.length < TELEGRAM_IMAGE_LIMIT;) {
    const batch = candidates.slice(index, index + Math.min(4, TELEGRAM_IMAGE_LIMIT - files.length));
    index += batch.length;
    const results = await Promise.allSettled(batch.map(async (url) => fetchImage(url)));
    files = selectTelegramImages([...files, ...results.flatMap((item) => item.status === 'fulfilled' ? [item.value] : [])]);
  }
  return files;
}

export function telegramImageUpload(chatId, files, replyTo) {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  if (replyTo) form.set('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  if (files.length === 1) {
    const file = files[0];
    form.set('document', new Blob([file.data], { type: file.type }), file.filename);
    return { method: 'sendDocument', form };
  }
  const media = files.map((file, index) => {
    const field = `image${index}`;
    form.set(field, new Blob([file.data], { type: file.type }), file.filename);
    return { type: 'document', media: `attach://${field}` };
  });
  form.set('media', JSON.stringify(media));
  return { method: 'sendMediaGroup', form };
}
