<script setup>
import { computed } from 'vue';
import { ShieldAlert } from 'lucide-vue-next';
const props = defineProps({ mail: { type: Object, required: true }, compact: Boolean });
const tags = computed(() => Array.isArray(props.mail.security_tags) ? props.mail.security_tags : []);
const risk = computed(() => {
  if (tags.value.some(tag => /^(?:DMARC_POLICY_(REJECT|QUARANTINE)|(?:R_)?SPF_FAIL|R_DKIM_REJECT)$/.test(tag)))
    return { level: 'red', label: '发件人伪造风险', text: '发件人身份验证失败，可能存在域名伪造。请勿转账或点击不明链接。' };
  if (tags.value.some(tag => /SPAMHAUS|BARRACUDA/.test(tag)))
    return { level: 'orange', label: '高危黑名单 IP', text: '发件服务器命中信誉黑名单，请谨慎核实邮件内容。' };
  if (tags.value.includes('SCAN_CONTEXT_INVALID'))
    return { level: 'orange', label: '发件人身份未核实', text: '缺少有效的投递信息，未完成安全检测。请谨慎处理链接、附件和验证码。' };
  if (tags.value.includes('SCAN_DISABLED'))
    return { level: 'yellow', label: '未启用安全检测', text: '本次未进行垃圾邮件与身份检测，请自行核实发件人。' };
  if (tags.value.includes('SCAN_UNAVAILABLE'))
    return { level: 'yellow', label: '安全检测暂不可用', text: '邮件已正常接收，但本次未完成垃圾邮件与身份检测，请谨慎处理。' };
  if (props.mail.folder === 'spam' || Number(props.mail.spam_score) >= 6 || tags.value.length)
    return { level: 'yellow', label: '疑似垃圾／诈骗', text: '邮件命中风险规则，请核实发件人，谨慎处理转账、附件与链接。' };
  return null;
});
const score = computed(() => typeof props.mail.spam_score === 'number' ? props.mail.spam_score.toFixed(1) : null);
</script>

<template>
  <span v-if="risk && compact" class="mail-risk-chip" :class="risk.level"><ShieldAlert :size="13" />{{ risk.label }}</span>
  <section v-else-if="risk" class="mail-security-banner" :class="risk.level" aria-label="邮件安全提示">
    <strong><ShieldAlert :size="19" />{{ risk.label }}<small v-if="score !== null">风险分 {{ score }}</small></strong>
    <p>{{ risk.text }}</p>
    <p v-if="mail.auth_summary?.whitelist">已按本邮箱白名单放入收件箱，仍保留检测记录。</p>
    <div v-if="tags.length" class="risk-tags"><span v-for="tag in tags" :key="tag">{{ tag }}</span></div>
    <details v-if="mail.auth_summary?.status === 'checked'"><summary>查看 SPF / DKIM / DMARC 校验结果</summary><pre>{{ JSON.stringify(mail.auth_summary, null, 2) }}</pre></details>
  </section>
</template>

<style scoped>
.mail-security-banner, .mail-risk-chip { --risk-color: #8a5a00; --risk-bg: #fff5d6; --risk-line: #e1c46c; color: var(--risk-color); background: var(--risk-bg); border: 1px solid var(--risk-line); }
.mail-security-banner.red, .mail-risk-chip.red { --risk-color: #a51d2d; --risk-bg: #fff0f1; --risk-line: #e8a3ac; }
.mail-security-banner.orange, .mail-risk-chip.orange { --risk-color: #914012; --risk-bg: #fff2e5; --risk-line: #e6b282; }
.mail-risk-chip { display: inline-flex; gap: 5px; align-items: center; align-self: flex-start; max-width: 100%; padding: 2px 7px; border-radius: 6px; font-size: var(--font-caption); line-height: 1.5; }
.mail-security-banner { padding: 14px 16px; margin-bottom: 22px; border-radius: var(--radius-sm); font-size: var(--font-control); overflow-wrap: anywhere; }
.mail-security-banner strong { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.mail-security-banner small { font-weight: 400; margin-left: auto; }
.mail-security-banner p { margin: 8px 0 0; }
.risk-tags { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 9px; }
.risk-tags span { border: 1px solid currentColor; border-radius: 5px; padding: 1px 5px; font-size: var(--font-caption); }
.mail-security-banner details { margin-top: 10px; }
.mail-security-banner summary { cursor: pointer; }
.mail-security-banner pre { white-space: pre-wrap; max-height: 240px; overflow: auto; font-size: 12px; }
:global([data-theme="dark"] .mail-security-banner), :global([data-theme="dark"] .mail-risk-chip) { --risk-color: #f4cf79; --risk-bg: #302a18; --risk-line: #695830; }
:global([data-theme="dark"] .mail-security-banner.red), :global([data-theme="dark"] .mail-risk-chip.red) { --risk-color: #ffb5be; --risk-bg: #341e26; --risk-line: #784550; }
:global([data-theme="dark"] .mail-security-banner.orange), :global([data-theme="dark"] .mail-risk-chip.orange) { --risk-color: #ffc28a; --risk-bg: #33261c; --risk-line: #785437; }
</style>
