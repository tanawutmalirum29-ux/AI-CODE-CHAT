import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const home = readFileSync(new URL('../public/home.html', import.meta.url), 'utf8');

test('credit plus lives in header; invite is a closed dialog outside main, not a bottom panel', () => {
  assert.match(home, /<header class="top">[\s\S]*id="credits"[\s\S]*id="inviteToggle"[\s\S]*<\/header>/);
  assert.match(home, /<\/main>\s*<dialog id="inviteDialog"/);
  assert.doesNotMatch(home, /<section class="panel home-invite"|inviteAutoOpened|inviteChevron/);
  assert.match(home, /classList\.toggle\('hidden', state\.admin \|\| me\.admin === true\)/);
});

test('invite dialog handles retry, duplicate submit, feedback and balance refresh with existing API', async () => {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', disabled: false, open: false, handlers: {}, attrs: {}, addEventListener(k, fn) { this.handlers[k] = fn; }, setAttribute(k,v) { this.attrs[k] = v; }, showModal() { this.open = true; }, close() { this.open = false; this.handlers.close?.(); }, focus() { this.focused = true; } });
    return nodes.get(id);
  };
  const state = { admin: false, me: { admin: false }, inviteBusy: false, refreshing: false };
  let calls = 0, refreshes = 0, resolve;
  const request = async (url, options) => {
    calls++; assert.equal(url, '/api/public/invite/redeem'); assert.equal(options.method, 'POST');
    const {code} = JSON.parse(options.body);
    if (code === 'bad') throw new Error('รหัสไม่ถูกต้อง');
    return new Promise(r => { resolve = r; });
  };
  const src = home.slice(home.indexOf('  function syncInviteControls()'), home.indexOf('  async function deleteItem'));
  vm.runInNewContext(src, { $, state, request, refresh: async () => { refreshes++; }, say() {}, delay: async () => {} });
  const submit = () => $('inviteForm').handlers.submit({preventDefault(){}});
  $('inviteToggle').handlers.click(); assert.equal($('inviteDialog').open,true);
  $('inviteCode').value = 'bad'; await submit(); assert.equal($('inviteStatus').textContent,'รหัสไม่ถูกต้อง'); assert.equal($('inviteCode').value,'bad'); assert.equal($('redeem').disabled,false);
  $('inviteCode').value = 'valid'; const pending = submit(); assert.equal($('redeem').disabled,true); await submit(); assert.equal(calls,2);
  resolve({creditApplied:true}); await pending; assert.equal(refreshes,1); assert.equal($('inviteCode').value,''); assert.equal($('redeem').disabled,false);
  $('inviteClose').handlers.click(); assert.equal($('inviteDialog').open,false); assert.equal($('inviteToggle').focused,true);
  state.admin = true; $('inviteToggle').handlers.click(); await submit(); assert.equal($('inviteDialog').open,false); assert.equal(calls,2);
});
