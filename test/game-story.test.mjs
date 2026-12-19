import test from 'node:test';
import assert from 'node:assert/strict';
import {gameEngine,storyGraph,validateStory} from '../public/game-story.mjs';
import {station} from '../public/game-station.mjs';

test('station branches preserve IDs, apply variables before entry conditions and change facial asset',()=>{
  const {story,plans} = station();
  assert.deepEqual(storyGraph(story).issues,[]);
  const {enter}=gameEngine(story);
  const [board,stay]=enter().choices;
  assert.deepEqual(enter(board.to,board.after).shot.assets,['station-rain','mina-worried']);
  assert.equal(enter(stay.to,stay.after).vars.trust,1);
  assert.deepEqual(enter(stay.to,stay.after).choices,[]);
  assert.equal(enter().vars.trust,0);
  assert.deepEqual(plans[2].refs,[plans[1].id]);
});
test('graph detects broken, unreachable and condition-blocked paths, disallows duplicate IDs',()=>{
  const {story}=station();
  const [start,end]=story.chapters[0].scenes;
  start.shots[0].choices[0].to='missing';
  end.when={key:true};
  assert.equal(storyGraph(story).issues.length,4);
  end.shots[0].id=start.id;
  assert.throws(()=>validateStory(story),/ID/);
});

test('entry conditions, relationship ranges and linked world records are checked',()=>{
  const {story}=station();
  const [opening,ending]=story.chapters[0].scenes;
  ending.shots[1].when={trust:{gte:1,lt:3}};
  assert.deepEqual(storyGraph(story).issues,[]);
  opening.when={trust:{gt:0}};
  opening.shots[0].location='unknown';
  assert.ok(storyGraph(story).issues.some(issue=>issue.includes('เข้าเกมไม่ได้')));
  assert.ok(storyGraph(story).issues.some(issue=>issue.includes('ไม่พบสถานที่')));
  ending.shots[1].when.trust={operation:'bad'};
  assert.throws(()=>validateStory(story),/gte/);
});
