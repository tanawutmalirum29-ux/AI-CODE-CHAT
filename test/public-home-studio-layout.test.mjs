import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const home = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
const css = await readFile(new URL('../public/studio-renovation.css', import.meta.url), 'utf8');

test('public home uses a one-page studio feed with chat-like turns', () => {
  assert.match(home, /แชตภาพล่าสุด/);
  assert.match(home, /class="gallery gallery-feed"/);
  assert.match(home, /card\.className = `turn-card/);
  assert.match(home, /turn-user-bubble/);
  assert.match(home, /turn-ai-head/);
  assert.match(home, /turn-media-grid/);
});

test('public home keeps the composer at the bottom with a floating settings panel', () => {
  assert.match(css, /\.studio-home \.layout \{[^}]*display:flex;[^}]*flex-direction:column/s);
  assert.match(css, /\.studio-home \.gallery-panel \{[^}]*order:1/s);
  assert.match(css, /\.studio-home \.home-composer \{[^}]*order:2/s);
  assert.match(css, /\.studio-home \.home-settings-panel \{[^}]*position:absolute;[^}]*bottom:calc\(100% \+ 8px\)/s);
});
