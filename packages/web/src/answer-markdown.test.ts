// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { answerDisplayParts, sourceMarkedParts, unplacedAnswerSourceIds } from './answer-markdown';
import { renderMarkdown } from './md';

const sources = ['a', 'b', 'c'].map(source_ref_id => ({ source_ref_id, label: '正文' }));
function answer(markdown: string) {
  const [part] = answerDisplayParts(sourceMarkedParts(markdown, sources), sources);
  if (part.kind !== 'html') throw Error('Expected an answer');
  const root = document.createElement('div');
  root.innerHTML = part.html;
  return root;
}

it('puts distinct sources together after the paragraph punctuation and strips only citation wrappers', () => {
  const root = answer('货币流通<sup>[[source:a]]</sup>，黄金（按固定比价）兑换（[[source:b]]、 [[source:a]]）。\n\n面积以 m<sup>2</sup> 表示 ( [[source:c]] )。');
  const paragraphs = root.querySelectorAll('p');
  expect(Array.from(paragraphs, p => p.textContent)).toEqual([
    '货币流通，黄金（按固定比价）兑换。2 个来源', '面积以 m2 表示。正文 [3]',
  ]);
  expect(paragraphs[0].lastElementChild?.tagName).toBe('BUTTON');
  expect(root.querySelectorAll('sup')).toHaveLength(1);
  expect(root.querySelector('sup')?.textContent).toBe('2');
});

it('keeps sources on their own list item or table cell when claims are compared', () => {
  const root = answer('- 第一条[[source:b]]。\n  - 第二条[[source:a]]。\n\n| 第一个说法 | 第二个说法 |\n| --- | --- |\n| 甲[[source:c]]。 | 乙[[source:b]]。 |');
  const parent = root.querySelector('li')!;
  expect(parent.firstElementChild?.textContent).toBe('正文 [2]');
  expect(parent.firstElementChild?.previousSibling?.textContent).toContain('第一条。');
  expect(parent.querySelector('li')?.textContent).toBe('第二条。正文 [1]');
  expect(Array.from(root.querySelectorAll('tbody td'), td => td.textContent)).toEqual(['甲。正文 [3]', '乙。正文 [2]']);
});

it('keeps a source-only line or paragraph with its preceding explanation', () => {
  const root = answer('第一段。\n[[source:a]]\n\n[[source:b]]\n\n**接着 *[[source:c]]* 解释。**');
  expect(root.querySelectorAll('p')).toHaveLength(2);
  expect(root.querySelector('p')?.querySelector('br')).toBeNull();
  expect(root.querySelector('p')?.lastElementChild?.textContent).toBe('2 个来源');
  expect(root.querySelector('p:last-child strong')?.textContent).toContain('解释。');
  expect(root.querySelector('p:last-child button')?.textContent).toBe('正文 [3]');
});

it('preserves emphasis ending in punctuation next to a source', () => {
  const root = answer('书里说：**美元可以按固定比价兑换黄金。**[[source:a]][[source:b]]');
  expect(root.querySelector('strong')?.textContent).toBe('美元可以按固定比价兑换黄金。');
  expect(root.querySelector('p')?.textContent).toBe('书里说：美元可以按固定比价兑换黄金。2 个来源');
});

it('renders bold quoted Chinese within an answer and keeps escaped and code examples literal', () => {
  const text = '缺的正是**“美元凭什么等于黄金”**这一步。';
  const root = answer(text + '\n\n`' + text + '`\n\n' + text.replaceAll('*', '\\*'));
  expect(root.querySelector('strong')?.textContent).toBe('“美元凭什么等于黄金”');
  expect(root.querySelector('code')?.textContent).toBe(text);
  expect(root.querySelector('p:last-child')?.textContent).toBe(text);
  expect(renderMarkdown(text)).toContain(text);
});

it('only lists sources that have no paragraph or playable example in an ordinary answer', () => {
  const text = { kind: 'markdown' as const, text: '第一段。\n\n第二段。' };
  const music = { kind: 'music_example' as const, example: { ref_id: 'melody', source_ref_id: 'a',
    label: 'C4', title: 'C4', kind: 'melody', tempo_bpm: 60, duration_ms: 500, notes: [] } };
  const cited = { kind: 'sources' as const, source_ref_ids: ['c'] };
  expect(unplacedAnswerSourceIds([text], sources)).toEqual(['a', 'b', 'c']);
  expect(unplacedAnswerSourceIds([text, cited, music], sources)).toEqual(['b']);
  expect(unplacedAnswerSourceIds([text, { kind: 'presentation', presentation_id: 'page', revision: 1 }], sources)).toEqual([]);
});
