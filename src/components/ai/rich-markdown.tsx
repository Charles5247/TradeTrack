'use client';

import * as React from 'react';
import { cn } from '@/lib/utils/cn';

export interface RichMarkdownProps {
  content: string;
  className?: string;
  streaming?: boolean;
}

type TableAlignment = 'left' | 'center' | 'right';

type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[]; start: number }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'code'; lang: string; code: string }
  | { type: 'table'; headers: string[]; alignments: TableAlignment[]; rows: string[][] };

function sanitizeHttpsUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function renderCurrencyHighlightedText(text: string, keyPrefix: string): React.ReactNode[] {
  // Remove any leftover stray ** or *** tokens so raw markers are never shown to users.
  const cleaned = text.replace(/\*{2,3}/g, '');
  if (!cleaned) return [];

  const currencyRe = /(₦\s?[\d,]+(?:\.\d{1,2})?(?:[kmbKMB])?|NGN\s?[\d,]+(?:\.\d{1,2})?)/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = currencyRe.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      parts.push(cleaned.slice(lastIndex, match.index));
    }
    parts.push(
      <span key={`${keyPrefix}-cur-${idx++}`} className="tt-tabular tabular-nums font-medium">
        {match[0]}
      </span>,
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < cleaned.length) {
    parts.push(cleaned.slice(lastIndex));
  }

  return parts;
}

function renderInlineFormatting(
  text: string,
  keyPrefix: string,
  streaming = false,
): React.ReactNode[] {
  let source = text;

  // During streaming, auto-close trailing unclosed *** or ** so raw asterisks never flicker.
  if (streaming) {
    const unclosedTriple = source.match(/(^|[^*])\*\*\*([^*\n]+)$/);
    if (unclosedTriple) {
      source = `${source}***`;
    } else {
      const unclosedDouble = source.match(/(^|[^*])\*\*([^*\n]+)$/);
      if (unclosedDouble) {
        source = `${source}**`;
      }
    }
  }

  const inlinePattern =
    /\[([^\]]+)\]\(([^)\s]+)\)|\*\*\*([^*\n]+?)\*\*\*|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|\*([^\s*](?:[^*\n]*?[^\s*])?)\*|_([^\s_](?:[^_\n]*?[^\s_])?)_/g;

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = inlinePattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(...renderCurrencyHighlightedText(source.slice(lastIndex, match.index), `${keyPrefix}-t-${idx++}`));
    }

    const [, linkLabel, linkUrl, boldItalic, boldAsterisk, boldUnderscore, italicAsterisk, italicUnderscore] =
      match;

    if (linkLabel !== undefined && linkUrl !== undefined) {
      const safeHref = sanitizeHttpsUrl(linkUrl);
      const labelNodes = renderInlineFormatting(linkLabel, `${keyPrefix}-lnk-${idx}`, streaming);
      if (safeHref) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${idx++}`}
            href={safeHref}
            target="_blank"
            rel="noreferrer noopener"
            className="font-medium text-[var(--c-primary)] underline decoration-[color-mix(in_oklch,var(--c-primary)_45%,transparent)] underline-offset-2 hover:text-[var(--c-primaryHover)]"
          >
            {labelNodes}
          </a>,
        );
      } else {
        // Strip unsafe javascript:/data:/non-https links and render only safe label text.
        nodes.push(<React.Fragment key={`${keyPrefix}-nolnk-${idx++}`}>{labelNodes}</React.Fragment>);
      }
    } else if (boldItalic !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}-bi-${idx++}`} className="font-semibold text-[var(--c-text)]">
          <em>{renderInlineFormatting(boldItalic, `${keyPrefix}-bi-in-${idx}`, streaming)}</em>
        </strong>,
      );
    } else if (boldAsterisk !== undefined || boldUnderscore !== undefined) {
      const inner = boldAsterisk ?? boldUnderscore ?? '';
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="font-semibold text-[var(--c-text)]">
          {renderInlineFormatting(inner, `${keyPrefix}-b-in-${idx}`, streaming)}
        </strong>,
      );
    } else if (italicAsterisk !== undefined || italicUnderscore !== undefined) {
      const inner = italicAsterisk ?? italicUnderscore ?? '';
      nodes.push(
        <em key={`${keyPrefix}-i-${idx++}`} className="italic">
          {renderInlineFormatting(inner, `${keyPrefix}-i-in-${idx}`, streaming)}
        </em>,
      );
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < source.length) {
    nodes.push(...renderCurrencyHighlightedText(source.slice(lastIndex), `${keyPrefix}-tail-${idx++}`));
  }

  return nodes;
}

function renderInline(text: string, keyPrefix: string, streaming = false): React.ReactNode[] {
  // Extract `inline code` first so markdown tokens inside backticks stay literal.
  const codePattern = /`([^`\n]+)`/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = codePattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(
        ...renderInlineFormatting(text.slice(lastIndex, match.index), `${keyPrefix}-fmt-${idx++}`, streaming),
      );
    }
    nodes.push(
      <code
        key={`${keyPrefix}-code-${idx++}`}
        className="rounded border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] px-1.5 py-0.5 font-mono text-[0.85em] text-[var(--c-text)]"
      >
        {match[1]}
      </code>,
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(...renderInlineFormatting(text.slice(lastIndex), `${keyPrefix}-fmt-${idx++}`, streaming));
  }

  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const withoutLeading = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutOuter = withoutLeading.endsWith('|') ? withoutLeading.slice(0, -1) : withoutLeading;
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < withoutOuter.length; i += 1) {
    if (withoutOuter[i] === '\\' && withoutOuter[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (withoutOuter[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += withoutOuter[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlignment[] | null {
  if (!line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    const clean = cell.trim();
    if (!/^:?-{3,}:?$/.test(clean)) return null;
    if (clean.startsWith(':') && clean.endsWith(':')) alignments.push('center');
    else if (clean.endsWith(':')) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:[-*_]\s*){3,}$/.test(line);
}

function parseBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*```([\w-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Pipe table (header row + separator row)
    if (line.includes('|') && i + 1 < lines.length) {
      const alignments = parseTableSeparator(lines[i + 1]);
      if (alignments) {
        const headers = splitTableRow(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        blocks.push({ type: 'table', headers, alignments, rows });
        continue;
      }
    }

    // Heading
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // Horizontal rule (must check before unordered list because `* * *` or `---` could overlap)
    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const itemMatch = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (itemMatch) {
          items.push(itemMatch[1]);
          i += 1;
        } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]} ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    const olFirstMatch = line.match(/^\s*(\d+)\.\s+(.*)$/);
    if (olFirstMatch) {
      const start = Number.parseInt(olFirstMatch[1], 10) || 1;
      const items: string[] = [];
      while (i < lines.length) {
        const itemMatch = lines[i].match(/^\s*\d+\.\s+(.*)$/);
        if (itemMatch) {
          items.push(itemMatch[1]);
          i += 1;
        } else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]} ${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'ol', items, start });
      continue;
    }

    // Paragraph (stop when next line begins another block type)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (
        !next.trim() ||
        /^\s*```/.test(next) ||
        /^\s*#{1,4}\s+/.test(next) ||
        isHorizontalRule(next) ||
        /^\s*>\s?/.test(next) ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+\.\s+/.test(next) ||
        (next.includes('|') && i + 1 < lines.length && parseTableSeparator(lines[i + 1]) !== null)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}

const HEADING_CLASSES: Record<1 | 2 | 3 | 4, string> = {
  1: 'mt-3 mb-1.5 text-base font-semibold tracking-tight text-[var(--c-text)] first:mt-0',
  2: 'mt-3 mb-1.5 text-[15px] font-semibold tracking-tight text-[var(--c-text)] first:mt-0',
  3: 'mt-2.5 mb-1 text-sm font-semibold text-[var(--c-text)] first:mt-0',
  4: 'mt-2 mb-1 text-sm font-medium text-[var(--c-text)] first:mt-0',
};

/**
 * Pure React, XSS-safe Markdown renderer for assistant prose and launcher replies.
 * Never uses dangerouslySetInnerHTML, strips non-HTTPS links, and formats ₦ amounts with tabular-nums.
 */
export function RichMarkdown({ content, className, streaming = false }: RichMarkdownProps) {
  const blocks = React.useMemo(() => parseBlocks(content), [content]);

  if (!content.trim()) return null;

  return (
    <div
      className={cn(
        'space-y-2.5 text-[14.5px] leading-[1.6] text-[var(--c-text)] [overflow-wrap:anywhere]',
        className,
      )}
    >
      {blocks.map((block, bIdx) => {
        switch (block.type) {
          case 'heading': {
            const Tag = (`h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4');
            return (
              <Tag key={`h-${bIdx}`} className={HEADING_CLASSES[block.level]}>
                {renderInline(block.text, `h-${bIdx}`, streaming)}
              </Tag>
            );
          }

          case 'hr':
            return <hr key={`hr-${bIdx}`} className="my-3 border-0 border-t border-[var(--c-border)]" />;

          case 'code':
            return (
              <pre
                key={`code-${bIdx}`}
                className="my-2 overflow-x-auto rounded-xl border border-[var(--c-border)] bg-[var(--c-surfaceAlt)] p-3 font-mono text-xs leading-relaxed text-[var(--c-text)]"
              >
                <code>{block.code}</code>
              </pre>
            );

          case 'blockquote':
            return (
              <blockquote
                key={`bq-${bIdx}`}
                className="my-2 border-l-2 border-[var(--c-primary)] pl-3.5 text-sm text-[var(--c-textMuted)]"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`bq-${bIdx}-${lIdx}`} className={lIdx > 0 ? 'mt-1' : undefined}>
                    {renderInline(line, `bq-${bIdx}-${lIdx}`, streaming)}
                  </p>
                ))}
              </blockquote>
            );

          case 'ul':
            return (
              <ul key={`ul-${bIdx}`} className="my-1.5 list-disc space-y-1 pl-5 marker:text-[var(--c-textMuted)]">
                {block.items.map((item, itemIdx) => (
                  <li key={`ul-${bIdx}-${itemIdx}`}>{renderInline(item, `ul-${bIdx}-${itemIdx}`, streaming)}</li>
                ))}
              </ul>
            );

          case 'ol':
            return (
              <ol
                key={`ol-${bIdx}`}
                start={block.start}
                className="my-1.5 list-decimal space-y-1 pl-5 marker:font-medium marker:text-[var(--c-textMuted)]"
              >
                {block.items.map((item, itemIdx) => (
                  <li key={`ol-${bIdx}-${itemIdx}`}>{renderInline(item, `ol-${bIdx}-${itemIdx}`, streaming)}</li>
                ))}
              </ol>
            );

          case 'table':
            return (
              <div
                key={`tbl-${bIdx}`}
                className="tt-responsive-table my-2.5 w-full min-w-0 overflow-x-hidden rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] sm:overflow-x-auto"
              >
                <table className="w-full min-w-0 border-collapse text-left text-xs sm:min-w-max sm:text-[13px]">
                  <thead>
                    <tr className="border-b border-[var(--c-border)] bg-[var(--c-surfaceAlt)]">
                      {block.headers.map((header, hIdx) => {
                        const align = block.alignments[hIdx] ?? 'left';
                        return (
                          <th
                            key={`th-${bIdx}-${hIdx}`}
                            style={{ textAlign: align }}
                            className="px-3 py-2 font-semibold text-[var(--c-text)] whitespace-nowrap"
                          >
                            {renderInline(header, `th-${bIdx}-${hIdx}`, streaming)}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`tr-${bIdx}-${rIdx}`}
                        className="border-b border-[var(--c-border)] last:border-b-0"
                      >
                        {block.headers.map((_, cIdx) => {
                          const align = block.alignments[cIdx] ?? 'left';
                          const cell = row[cIdx] ?? '';
                          return (
                            <td
                              key={`td-${bIdx}-${rIdx}-${cIdx}`}
                              data-label={block.headers[cIdx]}
                              style={{ textAlign: align }}
                              className="min-w-0 px-3 py-2 text-[var(--c-text)]"
                            >
                              {renderInline(cell, `td-${bIdx}-${rIdx}-${cIdx}`, streaming)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'paragraph':
          default:
            return (
              <p key={`p-${bIdx}`}>
                {block.lines.map((line, lIdx) => (
                  <React.Fragment key={`p-${bIdx}-${lIdx}`}>
                    {lIdx > 0 && <br />}
                    {renderInline(line, `p-${bIdx}-${lIdx}`, streaming && lIdx === block.lines.length - 1)}
                  </React.Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
