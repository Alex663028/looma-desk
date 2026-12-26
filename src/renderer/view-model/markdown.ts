// A small, safe Markdown renderer for agent output.
//
// Harnesses render Markdown because models emit it. This produces a token stream
// rather than HTML strings, so the React layer builds elements directly and there is
// no `dangerouslySetInnerHTML` anywhere. Anything it does not understand stays
// visible as plain text instead of disappearing.
//
// Supported: fenced code blocks, inline code, bold, italic, strikethrough, links,
// headings, unordered and ordered lists, blockquotes, horizontal rules, paragraphs.

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'strike'; text: string }
  | { kind: 'link'; text: string; href: string };

export type Block =
  | { kind: 'paragraph'; spans: Inline[] }
  | { kind: 'heading'; level: number; spans: Inline[] }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; ordered: boolean; items: Inline[][] }
  | { kind: 'quote'; spans: Inline[] }
  | { kind: 'rule' }
  | { kind: 'table'; head: Inline[][]; rows: Inline[][][] };

const SAFE_SCHEMES = ['http://', 'https://', 'mailto:'];

/** Only schemes that cannot execute script are allowed through. */
export function isSafeHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) return true;
  return SAFE_SCHEMES.some((s) => trimmed.startsWith(s));
}

/**
 * Splits inline Markdown into spans.
 * Order matters: inline code first, so `**` inside backticks stays literal.
 */
export function parseInline(text: string): Inline[] {
  const spans: Inline[] = [];
  let rest = text;

  const push = (span: Inline): void => {
    if (span.text.length === 0) return;
    spans.push(span);
  };

  while (rest.length > 0) {
    // Inline code
    const code = /^`([^`]+)`/.exec(rest);
    if (code) {
      push({ kind: 'code', text: code[1]! });
      rest = rest.slice(code[0].length);
      continue;
    }
    // Link: [text](href)
    const link = /^\[([^\]]*)\]\(([^)\s]+)\)/.exec(rest);
    if (link) {
      const href = link[2]!;
      // An unsafe target is shown as text, never as a clickable link.
      if (isSafeHref(href)) {
        spans.push({ kind: 'link', text: link[1] || href, href });
      } else {
        push({ kind: 'text', text: link[0] });
      }
      rest = rest.slice(link[0].length);
      continue;
    }
    // Bold, italic, strikethrough
    const strong = /^\*\*([^*]+)\*\*|^__([^_]+)__/.exec(rest);
    if (strong) {
      push({ kind: 'strong', text: strong[1] ?? strong[2] ?? '' });
      rest = rest.slice(strong[0].length);
      continue;
    }
    const strike = /^~~([^~]+)~~/.exec(rest);
    if (strike) {
      push({ kind: 'strike', text: strike[1]! });
      rest = rest.slice(strike[0].length);
      continue;
    }
    const em = /^\*([^*\n]+)\*|^_([^_\n]+)_/.exec(rest);
    if (em) {
      push({ kind: 'em', text: em[1] ?? em[2] ?? '' });
      rest = rest.slice(em[0].length);
      continue;
    }
    // Plain run up to the next special character.
    const plain = /^[^`*_~[]+/.exec(rest);
    if (plain) {
      push({ kind: 'text', text: plain[0] });
      rest = rest.slice(plain[0].length);
      continue;
    }
    // A lone special character: keep it visible rather than dropping it.
    push({ kind: 'text', text: rest[0]! });
    rest = rest.slice(1);
  }
  return spans;
}

/** Parses a whole document into blocks. Fenced code is captured verbatim. */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;

    // Fenced code block
    const fence = /^\s*```(\S*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1] ?? '';
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index]!)) {
        body.push(lines[index]!);
        index += 1;
      }
      index += 1; // consume the closing fence (or run off the end harmlessly)
      blocks.push({ kind: 'code', language, text: body.join('\n') });
      continue;
    }

    // Blank line
    if (line.trim() === '') {
      index += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push({ kind: 'rule' });
      index += 1;
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, spans: parseInline(heading[2]!) });
      index += 1;
      continue;
    }

    // Blockquote (consecutive lines join)
    if (/^\s*>\s?/.test(line)) {
      const parts: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index]!)) {
        parts.push(lines[index]!.replace(/^\s*>\s?/, ''));
        index += 1;
      }
      blocks.push({ kind: 'quote', spans: parseInline(parts.join(' ')) });
      continue;
    }

    // Lists
    const bullet = /^\s*[-*+]\s+(.*)$/;
    const ordered = /^\s*(\d+)[.)]\s+(.*)$/;
    if (bullet.test(line) || ordered.test(line)) {
      const isOrdered = ordered.test(line);
      const items: Inline[][] = [];
      while (index < lines.length) {
        const current = lines[index]!;
        const match = isOrdered ? ordered.exec(current) : bullet.exec(current);
        if (!match) break;
        items.push(parseInline((isOrdered ? match[2] : match[1]) ?? ''));
        index += 1;
      }
      blocks.push({ kind: 'list', ordered: isOrdered, items });
      continue;
    }

    // Table: header row, --- separator row, then body rows. Models emit these
    // constantly; rendering them as a paragraph of pipes is unreadable.
    if (line.includes('|') && index + 1 < lines.length
      && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[index + 1]!)
      && lines[index + 1]!.includes('-')) {
      const cells = (row: string): Inline[][] => row.trim().replace(/^\||\|$/g, '')
        .split('|').map((c) => parseInline(c.trim()));
      const head = cells(line);
      index += 2;
      const rows: Inline[][][] = [];
      while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim() !== '') {
        rows.push(cells(lines[index]!));
        index += 1;
      }
      blocks.push({ kind: 'table', head, rows });
      continue;
    }

    // Paragraph: consecutive non-blank lines that are not another block start.
    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index]!;
      if (current.trim() === '') break;
      if (/^\s*```/.test(current)) break;
      if (/^#{1,6}\s/.test(current)) break;
      if (/^\s*>\s?/.test(current)) break;
      if (/^\s*([-*_])\1{2,}\s*$/.test(current)) break;
      if (bullet.test(current) || ordered.test(current)) break;
      if (current.includes('|') && index + 1 < lines.length
        && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[index + 1]!)) break;
      paragraph.push(current);
      index += 1;
    }
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', spans: parseInline(paragraph.join(' ')) });
    } else {
      // Defensive: never loop forever on an unexpected line.
      blocks.push({ kind: 'paragraph', spans: parseInline(line) });
      index += 1;
    }
  }
  return blocks;
}

/** Plain text of a block, for search, copy and accessibility labels. */
export function blockText(block: Block): string {
  switch (block.kind) {
    case 'code': return block.text;
    case 'list': return block.items.map((item) => item.map((s) => s.text).join('')).join('\n');
    case 'rule': return '';
    case 'table': return [block.head, ...block.rows]
      .map((row) => row.map((c) => c.map((x) => x.text).join('')).join(' | ')).join('\n');
    default: return block.spans.map((s) => s.text).join('');
  }
}

export function markdownToPlainText(source: string): string {
  return parseMarkdown(source).map(blockText).join('\n').trim();
}
