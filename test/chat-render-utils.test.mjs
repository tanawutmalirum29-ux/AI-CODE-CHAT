import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { codeBlockHtml, formatToolDuration, highlightToLines, inlineMarkdown, markdownToHtml, summarizeToolGroup, toolMeta } from '../public/chat-render-utils.mjs';

test('syntax highlighting escapes HTML and never lets a span cross a line', () => {
  const lines = highlightToLines('const a = "<b>"; /* x\ny */\nreturn a', 'js');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /tk-kw">const/);
  assert.match(lines[0], /&lt;b&gt;/);
  assert.doesNotMatch(lines.join('\n'), /<b>/);
  for (const line of lines) assert.equal((line.match(/<span/g) || []).length, (line.match(/<\/span>/g) || []).length);
});

test('unknown languages and diff blocks degrade safely', () => {
  assert.deepEqual(highlightToLines('a<b', 'klingon'), ['a&lt;b']);
  const diff = highlightToLines('+x\n-y\n@@ z', 'diff');
  assert.match(diff[0], /tk-da/); assert.match(diff[1], /tk-dd/); assert.match(diff[2], /tk-dm/);
});

test('code blocks show language, line count, numbering and collapse long code only when final', () => {
  const short = codeBlockHtml({ code: 'a\nb', lang: 'py', index: 3 });
  assert.match(short, /Python/); assert.match(short, /2 บรรทัด/); assert.match(short, /class="code numbered"/); assert.match(short, /data-i="3"/);
  const long = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
  assert.match(codeBlockHtml({ code: long, lang: 'js' }), /collapsed/);
  assert.doesNotMatch(codeBlockHtml({ code: long, lang: 'js', live: true }), /collapsed|data-a="copy"/);
});

test('markdown renders headings, lists, tables, quotes and only safe links', () => {
  const html = markdownToHtml('# หัวข้อ\n- a\n- b\n\n1. x\n\n| h | i |\n|---|---|\n| 1 | 2 |\n\n> q');
  for (const tag of ['<h3>', '<ul>', '<ol>', '<table>', '<blockquote>']) assert.ok(html.includes(tag), tag);
  assert.match(inlineMarkdown('[ok](https://example.com)'), /<a href="https:\/\/example\.com"/);
  assert.doesNotMatch(inlineMarkdown('[bad](javascript:alert(1))'), /<a /);
  assert.doesNotMatch(markdownToHtml('<script>alert(1)</script>'), /<script>/);
  assert.match(inlineMarkdown('`<i>` **b**'), /<code>&lt;i&gt;<\/code> <b>b<\/b>/);
});

test('tool metadata, duration and group summary', () => {
  assert.equal(toolMeta('local_read').verb, 'อ่านไฟล์');
  assert.equal(toolMeta('local_write_files').kind, 'edit');
  assert.equal(toolMeta('something_else').kind, 'tool');
  assert.equal(formatToolDuration(300), '300 ms');
  assert.equal(formatToolDuration(2500), '2.5 วินาที');
  const sum = summarizeToolGroup([{ name: 'local_read', st: 'ok' }, { name: 'local_write_files', st: 'err' }, { name: 'local_run', st: 'run' }]);
  assert.deepEqual([sum.total, sum.failed, sum.running], [3, 1, 1]);
});

test('index.html uses the new renderer and keeps toggle state across repaints', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /from "\/chat-render-utils\.mjs"/);
  assert.match(html, /const uiOpen = new Map\(\)/);
  assert.match(html, /addEventListener\('toggle'/);
  assert.match(html, /const toolGroupHtml = /);
  assert.match(html, /data-a === 'toggle-code'|dataset\.a === 'toggle-code'/);
});

test('each nonempty quoted prompt has its own copy action and preserves empty lines', () => {
  const html = markdownToHtml('intro\n> **one**\r\n>\r\n> <img> & two\n\n> other\n\n>\n\nend');
  assert.equal((html.match(/data-a="copy-block"/g) || []).length, 2);
  assert.ok(html.includes('<span class="block-text"><b>one</b>\n\n&lt;img&gt; &amp; two</span>'));
  assert.ok(html.includes('<span class="block-text">other</span>'));
  assert.doesNotMatch(markdownToHtml('intro\n- item\n\n>  '),/copy-block/);
});
