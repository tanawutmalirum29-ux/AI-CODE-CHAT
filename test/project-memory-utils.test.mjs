import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeAgentProgressMirror } from '../src/context/project-memory-utils.js';

test('Project Memory: progress mirror preserves user notes and replaces only the reserved block', () => {
  const old = 'Architecture: modules are isolated.\n\n[Agent Progress Mirror]\nold progress\n[/Agent Progress Mirror]\n\nUser note after mirror';
  const next = mergeAgentProgressMirror(old, 'Goal: finish tests');
  assert.match(next, /^Architecture: modules are isolated\./);
  assert.match(next, /Goal: finish tests/);
  assert.match(next, /User note after mirror/);
  assert.doesNotMatch(next, /old progress/);
  assert.equal((next.match(/\[Agent Progress Mirror\]/g) || []).length, 1);
});

test('Project Memory: removing progress clears only the reserved mirror', () => {
  const old = 'Decision: keep API compatible.\n\n[Agent Progress Mirror]\nold progress\n[/Agent Progress Mirror]\n\nManual note';
  assert.equal(mergeAgentProgressMirror(old, ''), 'Decision: keep API compatible.\n\nManual note');
});

test('Project Memory: progress mirror replaces legacy start-only blocks from early builds', () => {
  const old = 'Keep this note.\n\n[Agent Progress Mirror]\nlegacy progress';
  const next = mergeAgentProgressMirror(old, 'new progress');
  assert.match(next, /Keep this note\./);
  assert.match(next, /new progress/);
  assert.doesNotMatch(next, /legacy progress/);
});

test('Project Memory: default keeps the full progress mirror; an explicit host cap remains opt-in', () => {
  const value = mergeAgentProgressMirror('manual note', 'x'.repeat(60000));
  assert.ok(value.length > 50000);
  const capped = mergeAgentProgressMirror('manual note', 'x'.repeat(20000), 4000);
  assert.ok(capped.length <= 4000);
});
