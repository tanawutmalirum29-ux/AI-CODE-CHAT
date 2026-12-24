import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeLegacyStudioSettings} from '../owner-studio-settings.mjs';
import {checkSharePrompt} from '../share-prompt-policy.mjs';
test('retired state retains legacy storage without enabling visitor service',()=>{
  const data={config:{enabled:true,providerId:'old',model:'image'},invites:{legacy:{enabled:true}},visitors:{v:{history:['keep']}}};
  const actual=normalizeLegacyStudioSettings(data);
  assert.equal(actual.config.enabled,false);
  assert.deepEqual(actual.config.modes.image,{providerId:'old',model:'image'});
  assert.deepEqual(actual.invites,data.invites);assert.deepEqual(actual.visitors,data.visitors);
});
test('share retains its existing prompt safety policy',()=>{
  assert.equal(checkSharePrompt('write javascript').allowed,true);
  assert.equal(checkSharePrompt('rape').allowed,false);
});
