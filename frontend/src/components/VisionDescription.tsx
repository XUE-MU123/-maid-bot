import { useState } from 'react';
import { BaseButton } from './ui';
import { formatVisionDescription } from '../lib/vision-presentation';

function CodeBlock({ text, language }: { text: string; language: string }) {
  const [status, setStatus] = useState('');
  async function copy() {
    try { await navigator.clipboard.writeText(text); setStatus('已复制'); }
    catch { setStatus('无法自动复制，请选择下方代码复制'); }
  }
  return <div className="vision-description-code"><div className="vision-description-code-toolbar"><span>{language || '代码'}</span><BaseButton size="small" onClick={() => { void copy(); }}>复制代码</BaseButton><span role="status">{status}</span></div><pre tabIndex={0}><code>{text}</code></pre></div>;
}

/** All content is React text. No raw HTML, remote markdown, URL/image loading or recognition. */
export function VisionDescription({ description }: { description: string }) {
  return <div className="vision-description-blocks">{formatVisionDescription(description).map((block, index) => {
    switch (block.kind) {
      case 'heading': return block.level <= 2 ? <h4 key={index}>{block.text}</h4> : <h5 key={index}>{block.text}</h5>;
      case 'paragraph': return <p key={index}>{block.text}</p>;
      case 'list': return block.ordered ? <ol key={index}>{block.items.map((text, i) => <li key={i}>{text}</li>)}</ol> : <ul key={index}>{block.items.map((text, i) => <li key={i}>{text}</li>)}</ul>;
      case 'rule': return <hr key={index}/>;
      case 'code': return <CodeBlock key={index} text={block.text} language={block.language}/>;
    }
  })}</div>;
}
