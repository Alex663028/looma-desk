import React from 'react';
import { parseMarkdown, type Block, type Inline } from '../view-model/markdown.ts';

// Renders the parsed Markdown model as React elements. No HTML strings and no
// dangerouslySetInnerHTML: every node is created here, so model output can never
// inject markup or script.

function renderInline(spans: Inline[]): React.ReactNode[] {
  return spans.map((span, i) => {
    switch (span.kind) {
      case 'code':
        return <code key={i} className="md__inline-code">{span.text}</code>;
      case 'strong':
        return <strong key={i}>{span.text}</strong>;
      case 'em':
        return <em key={i}>{span.text}</em>;
      case 'strike':
        return <s key={i}>{span.text}</s>;
      case 'link':
        return (
          <a key={i} href={span.href} target="_blank" rel="noreferrer noopener" className="md__link">
            {span.text}
          </a>
        );
      default:
        return <React.Fragment key={i}>{span.text}</React.Fragment>;
    }
  });
}

function renderBlock(block: Block, key: number): React.ReactNode {
  switch (block.kind) {
    case 'heading': {
      const Tag = `h${Math.min(6, Math.max(1, block.level))}` as 'h1';
      return <Tag key={key} className="md__h">{renderInline(block.spans)}</Tag>;
    }
    case 'paragraph':
      return <p key={key} className="md__p">{renderInline(block.spans)}</p>;
    case 'code':
      return (
        <pre key={key} className="md__code">
          {block.language ? <span className="md__lang">{block.language}</span> : null}
          <code>{block.text}</code>
        </pre>
      );
    case 'list':
      return block.ordered
        ? <ol key={key} className="md__list">{block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ol>
        : <ul key={key} className="md__list">{block.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ul>;
    case 'quote':
      return <blockquote key={key} className="md__quote">{renderInline(block.spans)}</blockquote>;
    case 'rule':
      return <hr key={key} className="md__rule" />;
    default:
      return null;
  }
}

export function Markdown({ source }: { source: string }): React.ReactElement {
  const blocks = parseMarkdown(source);
  return <div className="md">{blocks.map(renderBlock)}</div>;
}
