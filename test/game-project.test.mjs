import {test} from 'node:test';
import assert from 'node:assert/strict';
import {station} from '../public/game-station.mjs';
import {command,newGame} from '../src/game/game-project.mjs';

const create=()=>command(newGame('p'),{op:'save',revision:0,...station(),produce:true});
test('revision guards, permissions, approvals, multiple versions and dependency queue',()=>{
  const g=create();
  assert.deepEqual(g.jobs.map(j=>j.status),['Draft','Draft','Draft']);
  assert.throws(()=>command(g,{op:'configure',revision:1},'model'),{status:403});
  command(g,{op:'configure',mode:'review',revision:1});
  assert.throws(()=>command(g,{op:'pause',revision:1}),{status:409});
  command(g,{op:'job',action:'approve',job:g.jobs[0].id,revision:2});
  assert.deepEqual(g.jobs.map(j=>j.status),['Ready','Draft','Draft']);
  command(g,{op:'configure',mode:'auto',revision:3});
  assert.deepEqual(g.jobs.map(j=>j.status),['Ready','Ready','Waiting for Dependency']);
  command(g,{op:'generate',asset:'mina-calm',count:3,revision:4});
  assert.equal(new Set(g.jobs.map(j=>j.id)).size,6);
});
test('paths, cycle detection, target and undo',()=>{
  for (const path of ['../file.png','assets/../key.png','assets/characters/MINA-calm.png','assets/new.jpg'])
    assert.throws(()=>command(create(),{op:'rename',asset:'station-rain',path,revision:1}));
  const data=station(); data.plans[1].refs=['mina-worried'];
  assert.throws(()=>command(create(),{op:'save',...data,revision:1}),/วน/);
  assert.throws(()=>command(create(),{op:'configure',mode:'auto',target:{repository:'tanawutmalirum29-ux/AI-CODE-CHAT',branch:'main'},revision:1}),/แยก/);
  const g=create();
  command(g,{op:'rename',asset:'mina-calm',path:'assets/new.png',revision:1});
  command(g,{op:'restore',from:1,revision:2});
  assert.deepEqual(g.plans,station().plans);
});
