"""Actual Node Studio -> HTTP FastAPI Bridge -> explicitly fake ComfyUI.

This verifies the cross-language protocol and disk recovery, not GPU inference.
"""
import base64
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import threading
import time

import pytest
import uvicorn

from fake_comfy import FakeComfy, png_bytes
from main import create_app
from settings import Settings

ROOT = Path(__file__).resolve().parents[3]
MODEL = "qwen-rapid-aio-nsfw-v23"
CHECKPOINT = "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js needed for actual Studio/Bridge integration")
def test_node_studio_restarts_and_recovers_from_real_bridge_without_regeneration(tmp_path, monkeypatch):
    config = {"default_model": MODEL, "models": [{"id": MODEL, "family": "qwen", "checkpoint": CHECKPOINT,
              "defaults": {"steps": 4, "cfg_scale": 1.0, "sampler": "euler_ancestral", "scheduler": "beta"}}]}
    cfg = tmp_path / "models.json"
    cfg.write_text(json.dumps(config))
    monkeypatch.setenv("VIDEO_JOB_DIR", str(tmp_path / "videos"))
    key = "integration-only-key-never-a-production-credential"
    with FakeComfy(checkpoints=(CHECKPOINT,)) as fake:
        fake.delay = 1.2
        settings = Settings(api_key=key, comfy_url=fake.url, models_config=cfg, job_dir=tmp_path / "image-jobs",
                            poll_interval=0.02, job_disk_reserve_bytes=0)
        app = create_app(settings)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            sock.listen(128)
            port = sock.getsockname()[1]
            server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="on", timeout_graceful_shutdown=3))
            thread = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
            thread.start()
            try:
                for _ in range(100):
                    if server.started:
                        break
                    time.sleep(0.02)
                assert server.started
                script = r"""
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStudio } from './src/studio/studio.js';
const base=process.env.TEST_BRIDGE_BASE, key=process.env.TEST_BRIDGE_KEY, dataDir=process.env.TEST_STUDIO_DATA;
const model='qwen-rapid-aio-nsfw-v23';
const provider={id:'gpu',name:'HTTP integration worker',type:'openai',baseUrl:base,apiKey:key,gpuEndpoint:true};
const deps={dataDir,allowPrivate:true,pollMs:20,assertPublic:async()=>{},
  loadSettings:async()=>({providers:[provider]}),
  resolveProvider:p=>({type:'openai',base,key,model:p.model,gpuEndpoint:true,memoryMode:'auto'})};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stateFile=path.join(dataDir,'studio',crypto.createHash('sha256').update('admin').digest('hex').slice(0,32),'state.json');
let studio=createStudio(deps);
try {
  const item=await studio.generate('admin',{kind:'image',model,prompt:'A ceramic teapot on a table',provider:{id:'gpu'},size:'512x512',seed:42,requestId:crypto.randomUUID()});
  let remoteId;
  for(let i=0;i<500;i++){
    const state=JSON.parse(fs.readFileSync(stateFile,'utf8'));
    remoteId=state.items[0].bridgeJob?.id;
    if(remoteId)break;
    await sleep(10);
  }
  assert.ok(remoteId,'actual Python Bridge accepted remote job ID');
  assert.equal(fs.readFileSync(stateFile,'utf8').includes(key),false);
  studio.close();
  await sleep(50);
  studio=createStudio(deps);
  let result;
  for(let i=0;i<1000;i++){
    result=studio.list('admin').find(row=>row.id===item.id);
    if(result?.status!=='running')break;
    await sleep(10);
  }
  assert.equal(result?.status,'done',JSON.stringify(result));
  assert.equal(result.outputs.length,1);
  assert.equal(result.outputs[0].mime,'image/png');
  const disk=JSON.parse(fs.readFileSync(stateFile,'utf8'));
  assert.equal(disk.items[0].bridgeJob.id,remoteId);
  const ref = studio.upload('admin', {name:'teapot.png',data:process.env.TEST_PNG});
  const edit = await studio.generate('admin',{kind:'image',model,prompt:'Color the teapot blue',provider:{id:'gpu'},
    refIds:[ref.id],size:'512x512',seed:42,requestId:crypto.randomUUID()});
  let edited;
  for (let i=0;i<700;i++){
    edited=studio.list('admin').find(row=>row.id===edit.id);
    if (edited?.status !== 'running') break;
    await sleep(15);
  }
  assert.equal(edited.status,'done',JSON.stringify(edited));
  assert.equal(edited.outputs[0].mime,'image/png');
  console.log(JSON.stringify({status:result.status,outputs:result.outputs.length,recovered:true}));
} finally { studio.close(); }
"""
                env = {**os.environ, "TEST_PNG": base64.b64encode(png_bytes()).decode(), "TEST_BRIDGE_BASE": f"http://127.0.0.1:{port}/v1", "TEST_BRIDGE_KEY": key,
                       "TEST_STUDIO_DATA": str(tmp_path / "studio")}
                result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                                        env=env, capture_output=True, text=True, timeout=25)
                assert result.returncode == 0, result.stderr
                assert json.loads(result.stdout)["recovered"] is True
                assert len(fake.prompts) == 2, "exactly one generation and one edit after restart"
                edit = list(fake.prompts.values())[1]
                assert edit["3"]["inputs"]["image1"] == ["8", 0]
                assert edit["8"]["inputs"]["image"] in fake.uploads
                graph = next(iter(fake.prompts.values()))
                sampler = graph["5"]["inputs"]
                assert (sampler["steps"], sampler["cfg"], sampler["sampler_name"], sampler["scheduler"]) == (4, 1, "euler_ancestral", "beta")
                assert key not in result.stdout
            finally:
                server.should_exit = True
                thread.join(timeout=10)
                assert not thread.is_alive(), "Bridge must shut down cleanly"
