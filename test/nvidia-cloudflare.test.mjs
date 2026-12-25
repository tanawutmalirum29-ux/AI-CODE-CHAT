import test from 'node:test';
import assert from 'node:assert/strict';
import { isNvidiaBase,isNvidiaKey,normalizeNvidiaKey,rankNvidiaModels,nvidiaMaxTokens,shouldPingOnQuickKey,withNvidiaEnvironmentProvider } from '../src/providers/provider-utils.js';
import { containerEnvironment,forwardedHeaders } from '../cloudflare/config.mjs';

test('NVIDIA key normalization and exact HTTPS host',()=>{
  assert.equal(normalizeNvidiaKey(' Bearer nvapi-example '),'nvapi-example');
  assert.equal(isNvidiaKey('NVAPI-test'),true);
  assert.equal(isNvidiaKey('nvapi-'),false);
  for(const bad of ['https://integrate.api.nvidia.com.evil.test/v1','http://integrate.api.nvidia.com/v1','https://integrate.api.nvidia.com/v1?x=1','https://user@integrate.api.nvidia.com/v1','https://integrate.api.nvidia.com:8443/v1']) assert.equal(isNvidiaBase(bad),false);
  assert.equal(isNvidiaBase('https://integrate.api.nvidia.com/v1/'),true);
});
test('rank only discovered chat candidates, not embeddings or generation endpoints',()=>{
  assert.deepEqual(rankNvidiaModels(['nvidia/nemotron-super','nvidia/nv-embed','qwen/qwen3-coder','qwen/qwen3-coder','model/image-generation']),['qwen/qwen3-coder','nvidia/nemotron-super']);
  assert.deepEqual(rankNvidiaModels(['nvidia/nv-embed']),[]);
  assert.equal(nvidiaMaxTokens(undefined),4096);
  assert.equal(nvidiaMaxTokens(8192),8192);
  assert.equal(shouldPingOnQuickKey('NVIDIA NIM'),false);
});
test('configured server key creates a keyless NVIDIA provider without duplicating it',()=>{
  const env={NVIDIA_API_KEY:'nvapi-example',NVIDIA_MODEL:'example/model'};
  const settings=withNvidiaEnvironmentProvider({providers:[{id:'other'}]},env);
  assert.equal(settings.providers.length,2);
  assert.equal(settings.providers[1].apiKey,'');
  assert.equal(settings.providers[1].model,'example/model');
  assert.deepEqual(withNvidiaEnvironmentProvider(settings,env),settings);
  assert.equal(JSON.stringify(settings).includes('nvapi-example'),false);
});
test('Cloudflare fails closed without database and stable session secret',()=>{
  assert.throws(()=>containerEnvironment({}),/DATABASE_URL/);
  const bindings={ADMIN_PASSWORD:'example',SESSION_SECRET:'s'.repeat(40),DATABASE_URL:'postgres://example',NVIDIA_API_KEY:'nvapi-example',GITHUB_TOKEN:'github_pat_fixture_for_container',LOCAL_RUN_ENABLED:'1',UNRELATED_SECRET:'no'};
  const env=containerEnvironment(bindings);
  const minimal=containerEnvironment({ADMIN_PASSWORD:'example',SESSION_SECRET:'s'.repeat(40),DATABASE_URL:'postgres://example'});
  assert.equal(minimal.ADMIN_PASSWORD,'example');
  assert.equal(minimal.NVIDIA_API_KEY,undefined);
  assert.equal(minimal.GITHUB_TOKEN,undefined);
  assert.equal(minimal.ADMIN_TOTP_SECRET,undefined);
  assert.equal(minimal.NVIDIA_MODEL,undefined);
  assert.equal(env.NVIDIA_API_KEY,'nvapi-example');
  assert.equal(env.GITHUB_TOKEN,bindings.GITHUB_TOKEN);
  assert.equal(env.LOCAL_RUN_ENABLED,'0');
  assert.equal(env.STORAGE_DRIVER,'postgres');
  assert.equal(env.UNRELATED_SECRET,undefined);
});
test('proxy rewrites untrusted forwarding headers and keeps origin/cookies',()=>{
  const request=new Request('https://app.example/api/settings',{headers:{'x-forwarded-host':'evil.test','x-forwarded-proto':'http','x-forwarded-for':'1.1.1.1','cf-connecting-ip':'203.0.113.2',origin:'https://app.example',cookie:'sid=sample'}});
  const headers=forwardedHeaders(request);
  assert.equal(headers.get('x-forwarded-host'),'app.example');
  assert.equal(headers.get('x-forwarded-proto'),'https');
  assert.equal(headers.get('x-forwarded-for'),'203.0.113.2');
  assert.equal(headers.get('origin'),'https://app.example');
  assert.equal(headers.get('cookie'),'sid=sample');
});
