// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RichMarkdown } from '@/components/ai/rich-markdown';

describe('RichMarkdown', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('renders headings, emphasis, lists, quotes, rules, code, and pipe tables with tabular-nums on ₦ values', async () => {
    const markdown = [
      '# Daily Stock Summary',
      '',
      'Total sales hit **₦145,500** across *12 receipts* with ***urgent*** restock items.',
      '',
      '> Check warehouse stock before reorder.',
      '',
      '---',
      '',
      '- **Rice 50kg**: ₦65,000 (`RICE-50`)',
      '- *Palm Oil*: ₦18,200',
      '',
      '1. Verify delivery note',
      '2. Approve stock intake',
      '',
      '| Item | Cost | Qty |',
      '| --- | ---: | ---: |',
      '| Milo Tin | ₦4,200 | 12 |',
    ].join('\n');

    await act(async () => {
      root.render(<RichMarkdown content={markdown} />);
    });

    expect(host.querySelector('h1')?.textContent).toBe('Daily Stock Summary');
    expect(host.querySelector('strong')?.textContent).toBe('₦145,500');
    expect(host.querySelector('em')?.textContent).toBe('12 receipts');
    expect(host.querySelector('blockquote')?.textContent).toContain('Check warehouse stock');
    expect(host.querySelector('hr')).not.toBeNull();
    expect(host.querySelector('code')?.textContent).toBe('RICE-50');
    expect(host.querySelectorAll('ul > li')).toHaveLength(2);
    expect(host.querySelectorAll('ol > li')).toHaveLength(2);
    expect(host.querySelectorAll('table tbody tr')).toHaveLength(1);
    expect(host.textContent).not.toContain('**');
    expect(host.textContent).not.toContain('***');

    const tabularSpans = Array.from(host.querySelectorAll('.tabular-nums'));
    expect(tabularSpans.some((el) => el.textContent?.includes('₦145,500'))).toBe(true);
    expect(tabularSpans.some((el) => el.textContent?.includes('₦4,200'))).toBe(true);
  });

  it('strips raw *** and ** markers even when streaming or malformed', async () => {
    await act(async () => {
      root.render(
        <RichMarkdown
          streaming
          content="Preparing **Royal Stallion Rice and ***more items"
        />,
      );
    });

    expect(host.textContent).not.toContain('**');
    expect(host.textContent).not.toContain('***');
    expect(host.textContent).toContain('Royal Stallion Rice');
  });

  it('strips javascript:/data: links, escapes raw HTML, and allows https:// links with safe rel attributes', async () => {
    const xssMarkdown = [
      'Click [bad js](javascript:alert(1)) or [bad data](data:text/html,<script>alert(1)</script>).',
      '',
      'Compare on [Konga](https://www.konga.com/rice) directly.',
      '',
      '<script>window.__pwned = true;</script><img src=x onerror=alert(1)>',
    ].join('\n');

    await act(async () => {
      root.render(<RichMarkdown content={xssMarkdown} />);
    });

    const links = Array.from(host.querySelectorAll('a'));
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe('https://www.konga.com/rice');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toBe('noreferrer noopener');
    expect(links[0].textContent).toBe('Konga');

    expect(host.textContent).toContain('bad js');
    expect(host.textContent).toContain('bad data');
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('img')).toBeNull();
  });
});
