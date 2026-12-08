const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character] || character);

/** HTML companion to the notification's plain-text body. Never interpret database text as markup. */
export function notificationEmailHtml(input: { title: string; body: string; type?: string | null }): string {
  const action = input.type === 'subscription_ending' || input.type === 'subscription_expired'
    ? { label: 'View subscription', href: 'https://www.trackasuwa.com/subscriptions' }
    : input.type === 'monthly_greeting'
      ? { label: 'Open TracKasuwa', href: 'https://www.trackasuwa.com/dashboard' }
      : null;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:32px 16px;background:#f3f6fb;color:#142239;font-family:Arial,Helvetica,sans-serif"><div style="max-width:520px;margin:0 auto;padding:32px;background:#fff;border:1px solid #dce5f0;border-radius:16px"><div style="margin-bottom:28px;white-space:nowrap"><img src="https://www.trackasuwa.com/icons/icon-96x96.png" alt="" width="36" height="36" style="display:inline-block;width:36px;height:36px;vertical-align:middle;margin-right:10px"><span style="display:inline-block;vertical-align:middle;font-size:21px;font-weight:bold;color:#142239">TracKasuwa</span></div><h1 style="font-size:24px;line-height:1.3;margin:0 0 16px">${escapeHtml(input.title)}</h1><p style="font-size:15px;line-height:1.6;white-space:pre-line;margin:0 0 24px">${escapeHtml(input.body)}</p>${action ? `<a href="${action.href}" style="display:inline-block;padding:14px 22px;background:#2477e6;color:#fff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:bold">${action.label}</a>` : ''}<p style="font-size:13px;line-height:1.6;color:#53647b;margin:24px 0 0">Need help? Reply to <a href="mailto:support@trackasuwa.com" style="color:#1769cf">support@trackasuwa.com</a>.</p></div></body></html>`;
}
