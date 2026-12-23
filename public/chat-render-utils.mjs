// Pure display helpers for the chat UI (no DOM, no network). Output is HTML strings built
// from escaped text only, so it is safe to assign to innerHTML.
import { toolDisplayState } from './activity-utils.mjs';

export const escHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/* ---------- Syntax highlighting (lightweight, dependency-free) ---------- */
const JS_KW = 'async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|of|private|protected|public|readonly|return|static|super|switch|this|throw|try|type|typeof|var|void|while|with|yield';
const PY_KW = 'and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield';
const SH_KW = 'if|then|else|elif|fi|for|while|do|done|case|esac|function|in|return|export|local|source|echo|cd|exit';
const SQL_KW = 'select|from|where|insert|into|values|update|set|delete|create|table|alter|drop|index|join|left|right|inner|outer|on|group|by|order|limit|having|and|or|not|null|as|distinct|union|primary|key|foreign|references|default|returning|begin|commit|rollback';
const LITERALS = 'true|false|null|undefined|NaN|Infinity|None|True|False';

const STR = `"(?:[^"\\\\\\n]|\\\\.)*"?|'(?:[^'\\\\\\n]|\\\\.)*'?`;
const NUM = '\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b';

const LANGS = {
  js: [['cm', '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)'], ['st', '`(?:[^`\\\\]|\\\\[\\s\\S])*`?|' + STR], ['kw', `\\b(?:${JS_KW})\\b`], ['lit', `\\b(?:${LITERALS})\\b`], ['nu', NUM], ['fn', '[A-Za-z_$][\\w$]*(?=\\()']],
  json: [['pr', '"(?:[^"\\\\\\n]|\\\\.)*"(?=\\s*:)'], ['st', STR], ['lit', `\\b(?:${LITERALS})\\b`], ['nu', '-?' + NUM]],
  py: [['cm', '#[^\\n]*'], ['st', '"""[\\s\\S]*?(?:"""|$)|\'\'\'[\\s\\S]*?(?:\'\'\'|$)|' + STR], ['kw', `\\b(?:${PY_KW})\\b`], ['lit', `\\b(?:${LITERALS})\\b`], ['nu', NUM], ['fn', '[A-Za-z_][\\w]*(?=\\()']],
  sh: [['cm', '(?:^|\\s)#[^\\n]*'], ['st', STR], ['va', '\\$\\{?[A-Za-z_][\\w]*\\}?'], ['kw', `\\b(?:${SH_KW})\\b`], ['fl', '(?:^|\\s)--?[A-Za-z][\\w-]*'], ['nu', NUM]],
  css: [['cm', '\\/\\*[\\s\\S]*?(?:\\*\\/|$)'], ['st', STR], ['kw', '@[\\w-]+'], ['pr', '[\\w-]+(?=\\s*:)'], ['nu', '#[0-9a-fA-F]{3,8}\\b|-?\\d*\\.?\\d+(?:px|rem|em|%|vh|vw|s|ms|deg)?']],
  html: [['cm', '<!--[\\s\\S]*?(?:-->|$)'], ['st', STR], ['kw', '<\\/?[A-Za-z][\\w:-]*|\\/?>'], ['pr', '[\\w:-]+(?==)']],
  sql: [['cm', '--[^\\n]*|\\/\\*[\\s\\S]*?(?:\\*\\/|$)'], ['st', "'(?:[^']|'')*'?"], ['kw', `\\b(?:${SQL_KW})\\b`], ['lit', '\\b(?:NULL|TRUE|FALSE)\\b'], ['nu', NUM]]
};
const ALIAS = {
  js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', typescript: 'js', tsx: 'js', node: 'js',
  json: 'json', jsonc: 'json', py: 'py', python: 'py', sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
  css: 'css', scss: 'css', html: 'html', xml: 'html', svg: 'html', vue: 'html', sql: 'sql', pgsql: 'sql'
};
const LABEL = { js: 'JavaScript', ts: 'TypeScript', tsx: 'TSX', jsx: 'JSX', mjs: 'JavaScript', json: 'JSON', py: 'Python', python: 'Python', sh: 'Shell', bash: 'Bash', shell: 'Shell', css: 'CSS', html: 'HTML', xml: 'XML', svg: 'SVG', sql: 'SQL', diff: 'Diff', md: 'Markdown', yaml: 'YAML', yml: 'YAML', txt: 'Text' };
const compiled = new Map();
const ruleRegex = family => {
  if (!compiled.has(family)) compiled.set(family, new RegExp(LANGS[family].map(([, source]) => `(${source})`).join('|'), 'gm'));
  return compiled.get(family);
};

export function languageLabel(lang) {
  const key = String(lang || '').toLowerCase();
  return Object.hasOwn(LABEL, key) ? LABEL[key] : (key ? key.toUpperCase() : 'โค้ด');
}

// Only split a known language from a filename. Other fence captions may be
// arbitrary phrases (including spaces and non-Latin scripts) chosen by the model.
const otherLanguages = new Set('c c++ cpp c# cs csharp go golang rust rs java kotlin kt swift dart ruby rb php lua r scala perl powershell ps1 cmd bat dockerfile toml ini graphql markdown patch matlab tex latex mermaid groovy zig vue svelte solidity'.split(' '));
const textKinds = new Set(['text', 'txt', 'plaintext', 'plain', 'prompt']);
function caption(value) {
  return value.replace(/^title\s*[:=]\s*/i, '').replace(/^(["'])(.*)\1$/, '$2').trim();
}

function nearbyTitle(before, code) {
  // Consider only the adjacent line in this segment, never another block or turn.
  const last = before.trimEnd().split('\n').pop().trim();
  const heading = last.length <= 160 && /^#{1,6}\s+(.+?)\s*#*$|^\*\*(.+?)\*\*[:：]?$|^(.{1,80})[:：]$/.exec(last);
  const prefix = /^\s*([\p{L}\p{M}][\p{L}\p{M}\d _-]{0,55})[:：](?=\s|$)/u.exec(code)?.[1]?.trim();
  if (/^negative(?: prompt)?$/i.test(prefix)) return 'Negative Prompt';
  if (/^scene lock$/i.test(prefix)) return 'Scene Lock';
  if (heading) {
    const title = (heading[1] || heading[2] || heading[3]).replace(/\*\*|`/g, '').replace(/[:：]$/, '').trim();
    if (title && title.length <= 140) return title;
  }
  return prefix || '';
}

export function fenceDisplay(info = '', before = '', code = '') {
  const raw = info.trim();
  const [, token = '', rest = ''] = /^([^\s:]+)(?:[\s:]+(.*))?$/.exec(raw) || [];
  const key = token.toLowerCase();
  const prose = textKinds.has(key);
  if (!prose && (Object.hasOwn(ALIAS, key) || Object.hasOwn(LABEL, key) || otherLanguages.has(key))) {
    return { lang: token, title: caption(rest) };
  }
  const explicit = caption(prose || key === 'code' ? rest : raw);
  // Keep the monospace layout for recognizable source without a language tag.
  if ((!raw || key === 'code') && /^\s*(?:[{\[]\s*["'{\]]|#!|<[/!\w]|(?:const|let|var|def|class|function|import|export|INSERT INTO|CREATE TABLE|SELECT .+ FROM)\s|(?:npm|git|curl|pip|sudo)\s)/i.test(code)) {
    return { lang: '', title: '' };
  }
  const title = explicit || nearbyTitle(before, code) || (key === 'prompt' ? 'Prompt' : 'ข้อความ');
  return { lang: '', title, prose: true };
}

/** Wrap a token so no <span> crosses a newline (lets us number lines safely). */
const spanLines = (cls, text) => text.split('\n').map(part => part ? `<span class="tk-${cls}">${escHtml(part)}</span>` : '').join('\n');

/** @returns {string[]} one HTML string per source line */
export function highlightToLines(code, lang = '') {
  const source = String(code ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '');
  const key = String(lang || '').toLowerCase();
  let html;
  if (key === 'diff' || key === 'patch') {
    html = source.split('\n').map(line => {
      const cls = /^(\+\+\+|---|@@)/.test(line) ? 'dm' : line.startsWith('+') ? 'da' : line.startsWith('-') ? 'dd' : '';
      return cls ? `<span class="tk-${cls}">${escHtml(line)}</span>` : escHtml(line);
    }).join('\n');
  } else {
    const family = Object.hasOwn(ALIAS, key) ? ALIAS[key] : null;
    if (!family || source.length > 40000) html = escHtml(source);
    else {
      const re = ruleRegex(family), names = LANGS[family].map(([name]) => name);
      let out = '', last = 0, match;
      re.lastIndex = 0;
      while ((match = re.exec(source))) {
        if (!match[0]) { re.lastIndex++; continue; }
        const index = names.findIndex((_, i) => match[i + 1] !== undefined);
        let text = match[0], start = match.index;
        if (family === 'sh' && /^\s/.test(text)) { out += escHtml(source.slice(last, start) + text.match(/^\s+/)[0]); start += text.match(/^\s+/)[0].length; text = text.trimStart(); last = start; }
        else out += escHtml(source.slice(last, start));
        out += spanLines(names[index], text);
        last = start + text.length;
      }
      html = out + escHtml(source.slice(last));
    }
  }
  return html.split('\n');
}

/** Fenced content shares the same actions. Only source code needs line numbers and highlighting. */
export function codeBlockHtml({ code, lang = '', title = '', prose = false, live = false, index = -1, maxCollapsedLines = 40 }) {
  const lines = prose ? null : highlightToLines(code, lang);
  const count = prose ? code.replace(/\n$/, '').split('\n').length : lines.length;
  const long = !live && count > maxCollapsedLines;
  const body = prose ? escHtml(code) : lines.map(line => `<span class="cl">${line || ' '}</span>`).join('');
  const name = escHtml(title || languageLabel(lang));
  const copy = live && (!prose || !code) ? '' : `<button class="g" data-a="${live ? 'copy-live' : 'copy'}"${live ? '' : ` data-i="${index}"`} aria-label="คัดลอก ${name}">คัดลอก</button>`;
  const save = live ? '' : `<button data-a="save" data-i="${index}" title="บันทึกลง workspace">บันทึกลง workspace</button>`;
  const badge = title && lang ? `<em>${escHtml(languageLabel(lang))}</em>` : '';
  const style = prose ? ' text-block' : count > 1 ? ' numbered' : '';
  const more = long ? `<button class="code-more" data-a="toggle-code">แสดง${prose ? 'ข้อความ' : 'โค้ด'}ทั้งหมด (${count} บรรทัด)</button>` : '';
  return `<div class="code${long ? ' long collapsed' : ''}${style}"><div class="bar"><span><b class="code-title">${name}</b>${badge}<small>${count} บรรทัด</small></span>${copy}${save}</div><pre><code>${body}</code></pre>${more}</div>`;
}

/* ---------- Markdown (chat subset) ---------- */
export function blockCopyButtonHtml(kind = 'quote') {
  const label = kind === 'tool' ? 'คัดลอกผลลัพธ์' : 'คัดลอกส่วนนี้';
  return `<button type="button" class="g block-copy" data-a="copy-block"><svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 5V4a2 2 0 0 0-2-2H5a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2h1"/></svg><span>${label}</span></button>`;
}

const safeUrl = url => /^(?:https?:\/\/|mailto:)/i.test(url) ? url : null;

export function inlineMarkdown(text) {
  const stash = [];
  let s = escHtml(text).replace(/`([^`\n]+)`/g, (_, code) => { stash.push(`<code>${code}</code>`); return `\u0000${stash.length - 1}\u0000`; });
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => { const href = safeUrl(url.replace(/&amp;/g, '&')); return href ? `<a href="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>` : m; })
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[+i]);
}

const splitRow = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
const isTableSep = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-') && line.includes('|');

/** Block-level markdown for chat prose: headings, lists, quotes, tables, rules, paragraphs. */
export function markdownToHtml(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let paragraph = [], list = null;
  const flushParagraph = () => { if (paragraph.length) { out.push(`<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`); paragraph = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map(item => `<li>${inlineMarkdown(item)}</li>`).join('')}</${list.tag}>`); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { flushParagraph(); flushList(); continue; }
    let m;
    if ((m = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line))) { flushParagraph(); flushList(); out.push(`<h${m[1].length + 2}>${inlineMarkdown(m[2])}</h${m[1].length + 2}>`); continue; }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flushParagraph(); flushList(); out.push('<hr>'); continue; }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushParagraph(); flushList();
      const head = splitRow(line), rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
      i--;
      out.push(`<div class="md-table"><table><thead><tr>${head.map(c => `<th>${inlineMarkdown(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, c) => `<td>${inlineMarkdown(r[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      flushParagraph(); flushList();
      const quote = [m[1]];
      while (i + 1 < lines.length && /^\s*>\s?/.test(lines[i + 1])) quote.push(lines[++i].replace(/^\s*>\s?/, ''));
      // Literal newlines let textContent copy the visible prompt, including blank lines.
      const button = quote.some(line => line.trim()) ? blockCopyButtonHtml() : '';
      out.push(`<blockquote>${button}<span class="block-text">${quote.map(inlineMarkdown).join('\n')}</span></blockquote>`);
      continue;
    }
    if ((m = /^\s*(?:[-*•])\s+(.+)$/.exec(line))) { flushParagraph(); if (list?.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; } list.items.push(m[1]); continue; }
    if ((m = /^\s*\d+[.)]\s+(.+)$/.exec(line))) { flushParagraph(); if (list?.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; } list.items.push(m[1]); continue; }
    flushList();
    paragraph.push(line);
  }
  flushParagraph(); flushList();
  return out.join('');
}

/* ---------- Tool metadata (what the agent is doing, in plain Thai) ---------- */
const ICON = {
  read: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h6l4 4v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9 2.5v4h4"/></svg>',
  search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/></svg>',
  tree: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5V12a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6.5a1 1 0 0 0-1-1H8L6.8 4H3a1 1 0 0 0-1 .5Z"/></svg>',
  edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13h2.6l7-7a1.8 1.8 0 0 0-2.6-2.6l-7 7V13Z"/><path d="m9.5 4.5 2 2"/></svg>',
  run: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 4.5 3.5 3.5L3 11.5"/><path d="M8 12h5"/></svg>',
  diff: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2v8"/><circle cx="5" cy="12" r="1.6"/><circle cx="11" cy="4" r="1.6"/><path d="M11 5.6V8a2 2 0 0 1-2 2H5"/></svg>',
  history: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.1L2.5 5.5"/><path d="M2.5 2.5v3h3"/><path d="M8 5v3.2l2 1.3"/></svg>',
  tool: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 2.5a3 3 0 0 0-2.8 4L2.8 11.4a1.4 1.4 0 0 0 2 2l4.9-4.9a3 3 0 0 0 4-2.8l-1.9 1.9-1.6-.4-.4-1.6 1.9-1.9a3 3 0 0 0-1.2-.2Z"/></svg>'
};
const TOOL_META = {
  local_tree: ['tree', 'ดูโครงสร้างโปรเจกต์', 'inspect'],
  local_read: ['read', 'อ่านไฟล์', 'inspect'],
  local_read_many: ['read', 'อ่านหลายไฟล์', 'inspect'],
  local_search: ['search', 'ค้นหาในโค้ด', 'inspect'],
  local_write_files: ['edit', 'เขียน/แก้ไฟล์', 'edit'],
  local_save: ['edit', 'บันทึกไฟล์', 'edit'],
  local_run: ['run', 'รันคำสั่ง', 'verify'],
  project_diff: ['diff', 'เปรียบเทียบการเปลี่ยนแปลง', 'verify'],
  project_restore_version: ['history', 'ย้อนเวอร์ชันโปรเจกต์', 'edit'],
  github_repositories: ['tree', 'ดูโปรเจกต์บน GitHub', 'inspect'],
  github_repo: ['tree', 'ตรวจข้อมูล GitHub', 'inspect'],
  github_tree: ['tree', 'ดูโครงสร้างบน GitHub', 'inspect'],
  github_read_file: ['read', 'อ่านไฟล์จาก GitHub', 'inspect'],
  github_search: ['search', 'ค้นหาใน GitHub', 'inspect'],
  github_commit_files: ['edit', 'บันทึก Commit บน GitHub', 'edit'],
  github_request: ['diff', 'จัดการ GitHub', 'tool']
};
export function toolMeta(name) {
  const tool = String(name || 'tool');
  const hit = TOOL_META[tool] || (tool.startsWith('project_') ? ['history', 'ข้อมูลเวอร์ชันและประวัติ', 'inspect'] : ['tool', tool, 'tool']);
  return { icon: ICON[hit[0]], verb: hit[1], kind: hit[2], name: tool };
}
export const toolIconHtml = kindKey => ICON[kindKey] || ICON.tool;

export function formatToolDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 950) return `${Math.max(1, Math.round(n))} ms`;
  const seconds = n / 1000;
  return seconds < 60 ? `${seconds.toFixed(seconds < 10 ? 1 : 0)} วินาที` : `${Math.floor(seconds / 60)} นาที ${Math.round(seconds % 60)} วินาที`;
}

/** Summary line for a run of consecutive tool calls, e.g. "อ่าน 3 · แก้ 2 · รัน 1". */
export function summarizeToolGroup(tools, live = true) {
  const count = { inspect: 0, edit: 0, verify: 0, tool: 0 };
  let failed = 0, running = 0, unresolved = 0;
  for (const t of tools) {
    count[toolMeta(t.name).kind]++;
    const state = toolDisplayState(t, live).tone;
    if (state === 'err') failed++;
    if (state === 'run' || state === 'queued') running++;
    if (state === 'cancelled' || state === 'unknown') unresolved++;
  }
  const parts = [];
  if (count.inspect) parts.push(`ตรวจสอบ ${count.inspect}`);
  if (count.edit) parts.push(`แก้ไข ${count.edit}`);
  if (count.verify) parts.push(`รัน/ตรวจ ${count.verify}`);
  if (count.tool) parts.push(`อื่นๆ ${count.tool}`);
  return { text: parts.join(' · '), failed, running, unresolved, total: tools.length };
}
