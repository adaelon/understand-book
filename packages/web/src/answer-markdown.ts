import { t as uiText } from './i18n';
import type { AgentAnswerPart } from './api';
import type { AgentAnswerSource } from './generated/AgentAnswerSource';
import { renderMarkdown } from './md';
import { sourceChipLabel } from './source-chip.js';
import { pitchName } from './music-example-player';

export interface AnswerHtmlPart {
  kind: "html";
  html: string;
  markdown: string[];
  /** Index in the delivered answer for each text segment; music labels only belong to the display. */
  sourcePartIndices: (number | null)[];
  blocks?: string[];
  socratic?: boolean;
}
export type AnswerDisplayPart = AnswerHtmlPart | Extract<AgentAnswerPart, { kind: "presentation" }>;

/** Bind raw teaching citations only to sources already published with this answer. */
export function sourceMarkedParts(text: string, sources: AgentAnswerSource[]): AgentAnswerPart[] {
  const known = new Set(sources.map(source => source.source_ref_id));
  const parts: AgentAnswerPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/\[\[source:([^\]]*)\]\]/g)) {
    parts.push({ kind: 'markdown', text: text.slice(cursor, match.index) });
    const id = match[1].trim();
    parts.push(known.has(id) ? { kind: 'sources', source_ref_ids: [id] } : { kind: 'markdown', text: uiText('（来源不可用）') });
    cursor = match.index! + match[0].length;
  }
  parts.push({ kind: 'markdown', text: text.slice(cursor) });
  return parts;
}

// Keep completed rendered blocks mounted while the active tail grows.
function draftMarkdownBlocks(html: string): string[] {
  const template = document.createElement("template");
  template.innerHTML = html;
  return Array.from(template.content.childNodes).flatMap(node => {
    if (node.nodeType === Node.ELEMENT_NODE) return [(node as Element).outerHTML];
    if (!node.textContent?.trim()) return [];
    const span = document.createElement("span"); span.textContent = node.textContent;
    return [span.outerHTML];
  });
}

// Markdown emphasis can close against punctuation, including the edge of a citation.
const INLINE_PLACEHOLDER = /⟦\uE000UB_(?:SOURCE|MUSIC)_(\d+)\uE001⟧/g;
function markerRun(kind: string): string {
  const marker = String.raw`⟦\uE000UB_${kind}_\d+\uE001⟧`;
  return `${marker}(?:[ \t]*${marker})*`;
}
const SOURCE_RUN = markerRun('SOURCE');
const BETWEEN_CITATIONS = /(⟦\uE000UB_SOURCE_\d+\uE001⟧)[ \t]*[,，、;；][ \t]*(?=⟦\uE000UB_SOURCE_\d+\uE001⟧)/g;
const SUPERSCRIPT_SOURCES = new RegExp(`<sup>[ \t]*(${SOURCE_RUN})[ \t]*</sup>`, 'gi');
const PARENTHESIZED_SOURCES = new RegExp(`[（(][ \t]*(${SOURCE_RUN})[ \t]*[）)]`, 'g');
const SOURCES_BEFORE_PUNCTUATION = new RegExp(`[ \t]*(${SOURCE_RUN})[ \t]*(?=[。，、；：！？,.;:!?])`, 'g');
const TABLE_MARKERS = markerRun('(?:SOURCE|MUSIC)');
const SOURCE_AFTER_TABLE_ROW = new RegExp(String.raw`^(\s*\|.*\|)[ \t]*(${TABLE_MARKERS})[ \t]*$`);
const TABLE_MARKER_LINE = new RegExp(String.raw`^[ \t]*(${TABLE_MARKERS})[ \t]*$`);
const CITATIONS_ONLY = new RegExp(`^${SOURCE_RUN}$`);

function placeTableSourcesInCells(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const putInLastCell = (row: string, tokens: string) => `${row.trimEnd().slice(0, -1)} ${tokens} |`;
  for (let index = 0; index < lines.length; index += 1) {
    const trailing = lines[index].match(SOURCE_AFTER_TABLE_ROW);
    if (trailing) {
      lines[index] = putInLastCell(trailing[1], trailing[2]);
      continue;
    }
    const standalone = lines[index].match(TABLE_MARKER_LINE);
    if (standalone && index > 0 && /^\s*\|.*\|\s*$/.test(lines[index - 1])) {
      lines[index - 1] = putInLastCell(lines[index - 1], standalone[1]);
      lines.splice(index, 1);
      index -= 1;
    }
  }
  return lines.join("\n");
}

/** Resolve the button's part indices against this turn's delivered bindings, in reading order. */
export function answerSourceIds(parts: AgentAnswerPart[], indices: string): string[] {
  const ids = new Set<string>();
  for (const index of indices.split(' ')) {
    const part = parts[Number(index)];
    if (part?.kind === 'sources') {
      for (const id of part.source_ref_ids) ids.add(id);
    }
  }
  return [...ids];
}

/** Saved book sources without an in-text citation have no paragraph attribution. */
export function unplacedAnswerSourceIds(parts: AgentAnswerPart[], sources: AgentAnswerSource[]): string[] {
  if (!sources.length || !parts.some(part => part.kind === 'markdown' && part.text.trim())) return [];
  const remaining = new Set(sources.map(source => source.source_ref_id));
  for (const part of parts) {
    if (part.kind === 'sources') {
      for (const id of part.source_ref_ids) remaining.delete(id);
    } else if (part.kind === 'music_example') {
      if (part.example.source_ref_id) remaining.delete(part.example.source_ref_id);
    } else if (part.kind !== 'markdown') {
      // Presentations and teaching activities own their own references.
      return [];
    }
  }
  return [...remaining];
}

function inlineSourceButton(indices: string, refs: string[], sources: AgentAnswerSource[], draft: boolean, canOpen: boolean): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = draft ? "agent-source-button draft-source" : "agent-source-button";
  button.dataset.answerSourceIndices = indices;
  button.setAttribute('data-reader-selection-ignore', '');
  button.disabled = !draft && !canOpen;
  if (!draft) {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("width", "14");
    icon.setAttribute("height", "14");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M12 7v14M3 18V5a2 2 0 0 1 2-2h4a3 3 0 0 1 3 3 3 3 0 0 1 3-3h4a2 2 0 0 1 2 2v13a1 1 0 0 1-1 1h-5a3 3 0 0 0-3 3 3 3 0 0 0-3-3H4a1 1 0 0 1-1-1Z");
    icon.append(path);
    button.append(icon);
  }
  const label = document.createElement("span");
  label.textContent = refs.length === 1
    ? sourceChipLabel(sources, refs[0], uiText('来源不可用'))
    : uiText('{0} 个来源', [refs.length]);
  button.append(label);
  return button;
}

function inlineMusicExample(example: import('./generated/MusicExample').MusicExample, index: number, draft: boolean): HTMLElement {
  const group = document.createElement('span');
  group.className = 'music-example-inline';
  const play = document.createElement('button');
  play.type = 'button'; play.className = 'music-example-play'; play.textContent = '▶';
  play.dataset.musicExampleIndex = String(index); play.disabled = draft;
  play.setAttribute('aria-label', uiText('试听') + ' ' + example.label);
  play.setAttribute('data-reader-selection-ignore', '');
  group.append(play);
  for (const token of example.label.split(/( → | \+ )/)) {
    const pitch = example.notes.find(note => {
      return token === pitchName(note.midi_pitch);
    });
    if (!pitch) {
      if (token === example.label) {
        const phrase = document.createElement('button');
        phrase.type = 'button'; phrase.className = 'music-example-note'; phrase.textContent = token;
        phrase.dataset.musicExampleIndex = String(index); phrase.disabled = draft;
        group.append(phrase);
      } else { group.append(document.createTextNode(token)); }
      continue;
    }
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'music-example-note'; button.textContent = token;
    button.dataset.musicExampleIndex = String(index); button.dataset.musicPitch = String(pitch.midi_pitch); button.disabled = draft;
    button.setAttribute('aria-label', uiText('试听') + ' ' + token);
    group.append(button);
  }
  return group;
}

interface AnswerDisplayOptions {
  draft?: boolean;
  canOpen?: boolean;
  render?: (source: string, options: { answer: true }) => string;
  sourcePlacement?: 'block-end' | 'inline';
}

export function answerDisplayParts(parts: AgentAnswerPart[], sources: AgentAnswerSource[], { draft = false, canOpen = true, render = renderMarkdown, sourcePlacement = 'block-end' }: AnswerDisplayOptions = {}): AnswerDisplayPart[] {
  const display: AnswerDisplayPart[] = [];
  let markdown = "";
  let markdownParts: string[] = [];
  let sourcePartIndices: (number | null)[] = [];
  const inlineSources = new Map<number, Extract<AgentAnswerPart, { kind: "sources" | "music_example" }>>();
  const flush = () => {
    if (!markdown) return;
    if (inlineSources.size === 0) {
      display.push({ kind: "html", html: render(markdown, { answer: true }), markdown: markdownParts, sourcePartIndices });
      markdown = "";
      markdownParts = [];
      sourcePartIndices = [];
      return;
    }
    const template = document.createElement("template");
    const text = sourcePlacement === 'block-end' ? markdown
      .replace(BETWEEN_CITATIONS, '$1')
      .replace(SUPERSCRIPT_SOURCES, '$1')
      .replace(PARENTHESIZED_SOURCES, '$1')
      .replace(SOURCES_BEFORE_PUNCTUATION, '$1') : markdown;
    template.innerHTML = render(placeTableSourcesInCells(text), { answer: true });
    const groupedSources = new Map<Element, number[]>();
    const buttonFor = (indices: string) => inlineSourceButton(indices, answerSourceIds(parts, indices), sources, draft, canOpen);
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
    for (const node of textNodes) {
      const content = node.textContent ?? "";
      if (!content.includes('\uE000UB_')) continue;
      let block = sourcePlacement === 'block-end' ? node.parentElement?.closest('p,li,td,th,h1,h2,h3,h4,h5,h6') : null;
      if (block && CITATIONS_ONLY.test(content.trim())) {
        // Sources sometimes arrive on a line or in a paragraph of their own.
        const previous = block.previousElementSibling;
        if (block.tagName === 'P' && block.firstChild === node && !node.nextSibling && previous?.tagName === 'P') {
          block.remove();
          block = previous;
        } else if (node.previousSibling?.nodeName === 'BR') {
          node.previousSibling.remove();
        }
      }
      const replacement = document.createDocumentFragment();
      let cursor = 0;
      for (const match of content.matchAll(INLINE_PLACEHOLDER)) {
        const index = Number(match[1]);
        const source = inlineSources.get(index);
        if (!source) continue;
        replacement.append(document.createTextNode(content.slice(cursor, match.index)));
        if (source.kind === 'music_example') {
          replacement.append(inlineMusicExample(source.example, index, draft));
        } else if (block) {
          const indices = groupedSources.get(block);
          if (indices) indices.push(index);
          else groupedSources.set(block, [index]);
        } else {
          replacement.append(buttonFor(String(index)));
        }
        cursor = match.index + match[0].length;
      }
      replacement.append(document.createTextNode(content.slice(cursor)));
      node.replaceWith(replacement);
    }
    for (const [block, indices] of groupedSources) {
      // A tight list item's own text ends before its nested list.
      const nested = block.tagName === 'LI' ? block.querySelector(':scope > ul, :scope > ol') : null;
      block.insertBefore(buttonFor(indices.join(' ')), nested);
    }
    display.push({ kind: "html", html: template.innerHTML, markdown: markdownParts, sourcePartIndices });
    markdown = "";
    markdownParts = [];
    sourcePartIndices = [];
    inlineSources.clear();
  };
  parts.forEach((part, index) => {
    if (part.kind === "markdown") {
      if (!part.text) return;
      markdown += part.text;
      markdownParts.push(part.text);
      sourcePartIndices.push(index);
    }
    else if (part.kind === "socratic_question") {
      flush();
      display.push({ kind: "html", html: render(part.text, { answer: true }), markdown: [part.text], sourcePartIndices: [index], socratic: true });
    }
    else if (part.kind === "sources") {
      markdown += `⟦\uE000UB_SOURCE_${index}\uE001⟧`;
      inlineSources.set(index, part);
    } else if (part.kind === "music_example") {
      markdown += `⟦\uE000UB_MUSIC_${index}\uE001⟧`;
      markdownParts.push(part.example.label);
      sourcePartIndices.push(null);
      inlineSources.set(index, part);
    } else if (part.kind === 'presentation') {
      flush();
      display.push(part);
    }
  });
  flush();
  return draft ? display.map(part => part.kind === 'html' ? { ...part, blocks: draftMarkdownBlocks(part.html) } : part) : display;
}

