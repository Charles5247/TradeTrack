import { expect, it } from 'vitest';
import { notificationEmailHtml } from './email-template';

it('renders a branded renewal notice with a safe action link', () => {
  const html = notificationEmailHtml({ title: 'Renew soon', body: 'Your plan ends tomorrow.', type: 'subscription_ending' });
  expect(html).toContain('TracKasuwa');
  expect(html).toContain('https://www.trackasuwa.com/subscriptions');
  expect(html).toContain('Your plan ends tomorrow.');
});

it('escapes notification content instead of inserting markup into an email', () => {
  const html = notificationEmailHtml({ title: '<script>alert(1)</script>', body: '<img src=x onerror=alert(1)>' });
  expect(html).toContain('&lt;script&gt;');
  expect(html).toContain('&lt;img');
  expect(html).not.toContain('<script>');
});
