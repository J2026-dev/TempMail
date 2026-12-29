import { getSetting } from '../settings.js';
import { ApiError } from '../http.js';
import { config } from '../config.js';
export const MIB = 1024 * 1024;
const ceilingMb = Number.parseInt(process.env.SMTP_MAX_MESSAGE_MB, 10);
export const SMTP_HARD_BYTES = Math.min(100, Math.max(1, Number.isFinite(ceilingMb) ? ceilingMb : 25)) * MIB;
export async function effectiveMessageBytes() {
  const configured = Number(await getSetting('max_message_size_mb', 15));
  return Math.min(SMTP_HARD_BYTES, (Number.isInteger(configured) && configured >= 1 && configured <= 100 ? configured : 15) * MIB);
}
export async function assertMimeSize(bytes) {
  if (bytes > await effectiveMessageBytes()) throw Object.assign(new ApiError(413, '完整 MIME 邮件超过大小限制', 'message_too_large'), { responseCode: 552 });
}
export function assertOutboundAttachments(attachments) {
  const bytes = attachments.reduce((sum, item) => sum + Number(item.data?.length || 0), 0);
  if (bytes > config.maxUploadMb * MIB || attachments.length > 10) throw new ApiError(413, '附件合计大小或数量超过限制', 'attachments_too_large');
}
