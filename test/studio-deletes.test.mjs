import test from 'node:test';
import assert from 'node:assert/strict';
import { createStudioDeletes } from '../public/studio-deletes.mjs';

function fixture() {
  const state = {threads:[{id:'a'},{id:'b'}], items:[
    {id:'one', threadId:'a', status:'done'}, {id:'two', threadId:'a', status:'done'},
    {id:'active', threadId:'b', status:'running'}
  ]};
  const events = [];
  const deletes = createStudioDeletes(state, () => events.push(visible()));
  const visible = () => deletes.visibleItems(state.items).map(i => i.id);
  return {state, deletes, events, visible};
}

test('overlapping deletions stay hidden across refreshes and roll back by ID', async () => {
  const {state, deletes, events, visible} = fixture();
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  const first = deletes.removeItems('one', () => a.promise);
  const second = deletes.removeItems('two', () => b.promise);
  assert.deepEqual(events, [['two','active'],['active']]);
  assert.equal(await deletes.removeItems('one',assert.fail),false);
  assert.equal(await deletes.removeItems('active',assert.fail),false);
  assert.equal(await deletes.removeItems(null,assert.fail),false);
  assert.equal(await deletes.removeThread('a',assert.fail),false);
  state.items = [{id:'new',threadId:'b',status:'done'},...structuredClone(state.items)];
  assert.deepEqual(visible(), ['new','active']);
  b.resolve({ok:true});
  await second;
  a.reject(new Error('conflict'));
  await assert.rejects(first,/conflict/);
  assert.deepEqual(visible(),['new','one','active']);
  assert.equal(deletes.busy(),false);
});

test('thread deletion keeps the last thread and running jobs accessible', async () => {
  const {state, deletes, visible} = fixture();
  const gate = Promise.withResolvers();
  assert.equal(await deletes.removeThread('b',assert.fail),false);
  const remove = deletes.removeThread('a', () => gate.promise);
  assert.deepEqual(visible(),['active']);
  assert.deepEqual(deletes.visibleThreads(),[{id:'b'}]);
  state.items[2].status = 'done';
  assert.equal(await deletes.removeThread('b',assert.fail),false);
  assert.equal(await deletes.removeItems('one',assert.fail),false);
  gate.resolve({ok:true});
  await remove;
  assert.deepEqual(state.threads,[{id:'b'}]);
  assert.deepEqual(state.items.map(i=>i.id),['active']);
});

test('public bulk delete respects server skips, running work and new arrivals', async () => {
  const {state, deletes, visible} = fixture();
  state.admin = true;
  assert.equal(await deletes.removeItems(null,assert.fail),false);
  state.admin = false;
  const gate = Promise.withResolvers();
  const clear = deletes.removeItems(null, () => gate.promise);
  assert.deepEqual(visible(),['active']);
  state.items.push({id:'new',status:'done'});
  gate.resolve({ok:true,removedIds:['two']});
  await clear;
  assert.deepEqual(visible(),['one','active','new']);
});
