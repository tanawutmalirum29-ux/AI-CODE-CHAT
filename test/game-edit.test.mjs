import {test} from 'node:test';
import assert from 'node:assert/strict';
import {newGame,command} from '../src/game/game-project.mjs';
import {editRecord,checkProject} from '../src/game/game-edit.mjs';
import {station} from '../public/game-station.mjs';

test('targeted story edits preview shared impact and preserve other nodes, IDs and revisions',async()=>{
  const g=command(newGame('p'),{op:'save',revision:0,...station()});
  const input={kind:'character',id:'mina',revision:1,json:'{"voice":"อ่อนโยน"}'};
  const {candidate,result}=editRecord(g,input,'coding/test');
  assert.deepEqual(result.shots,['platform','board','stay']);
  assert.equal(candidate.story.characters[0].voice,'อ่อนโยน');
  assert.deepEqual(g.story,station().story);
  assert.deepEqual(candidate.story.chapters,g.story.chapters);
  assert.equal(candidate.events.at(-1).action,'patch');
  assert.throws(()=>editRecord(candidate,input,'coding/test'),{status:409});
  assert.throws(()=>editRecord(g,{...input,json:'{"id":"rename"}'},'coding/test'),/ID/);
  const scene=editRecord(g,{kind:'scene',id:'rain',revision:1,json:'{"name":"กลางฝน"}'},'coding/test');
  assert.deepEqual(scene.result.shots,['platform']);
  assert.deepEqual(scene.candidate.story.chapters[0].scenes[0].shots,g.story.chapters[0].scenes[0].shots);
  const check=await checkProject({},'owner',candidate);
  assert.equal(check.ready,false);
  assert.equal(check.media.length,3);
  assert.equal(check.media[0].status,'Missing');
  g.permissions.edit=false;
  assert.throws(()=>editRecord(g,input,'coding/test'),{status:403});
});
