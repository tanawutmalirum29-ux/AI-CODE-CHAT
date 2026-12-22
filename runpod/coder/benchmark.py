"""Opt-in smoke tests using a loaded model and real Git + sandbox. No GitHub writes."""
import argparse
import json
import tempfile
import time
from pathlib import Path

from agent import Agent
from model import LocalModel, MODELS
from sandbox import run

BASE={"round":0,"rounds":14,"tokens":0,"head":"aicc/benchmark","base":"1"*40}
CASES={
    "bug":("fix","Fix add() in math.js. Run node --test and use diff before finish. Never edit the tests.",
           {"math.js":"exports.add = (a,b) => a-b;\n",
            "math.test.js":"const {test}=require('node:test');\nconst {strictEqual}=require('node:assert');\nconst {add}=require('./math');\ntest('adds',()=>strictEqual(add(3,2),5));\n"}),
    "feature":("edit","Run npm run build to see the error. Fix math.js and add exports.double(n) returning twice n. "
               "Export double from index.js too. Run node --test, inspect diff, finish. Keep existing tests unchanged.",
               {"math.js":"exports.add = (a,b) => a + ;\n","index.js":"exports.add=require('./math').add;\n",
                "package.json":'{"scripts":{"build":"node --check math.js"}}',
                "feature.test.js":"const m=require('./index'); const eq=require('node:assert').strictEqual; eq(m.add(2,3),5); eq(m.double(4),8);\n"}),
    "site":("create","Create a minimal home page index.html with heading Tea and a Node API api.js. "
            "Export handler(req,res) returning JSON {ok:true} at /health. Use CommonJS, no dependencies. Add site.test.js with node:test. Read the HTML and call the real handler with a stub response, no sockets. "
            "Run node --test then diff and finish.",{})
}


def benchmark(name,model,rate,folder):
    mode,task,files=CASES[name]
    job={**BASE,"task":task,"model":model.model,"mode":mode}
    started=time.monotonic()
    with tempfile.TemporaryDirectory(dir=folder) as root:
        work=Path(root)/"src"
        work.mkdir()
        for path,text in files.items():
            (work/path).write_text(text)
        def cancel():
            if time.monotonic()-started>1800:
                raise RuntimeError("Time limit")
        agent=Agent(work,job,{},model,lambda _:None,lambda text:print(text,end="",flush=True),cancel)
        passed=False
        try:
            agent.loop()
            for path,value in files.items():
                if path.endswith(".test.js") and (work/path).read_text()!=value:
                    raise RuntimeError("Original tests were changed")
            if name=="site":
                (work/"independent.test.js").write_text("""const assert=require('node:assert');
assert.match(require('node:fs').readFileSync('index.html','utf8'),/<h1[^>]*>[^<]*Tea/i);
let end=false;
require('./api').handler({method:'GET',url:'/health'}, {setHeader(){},writeHead(){},end(body){
  assert.equal(JSON.parse(body).ok,true);end=true;
}});
assert.ok(end);""")
            code,output=run(work,"node --test",cancel,lambda _:None)
            if code:
                print(output)
            passed=code==0
        except Exception as exc:
            print(type(exc).__name__,exc)
        state=agent.state
        seconds=time.monotonic()-started
        print(json.dumps(dict(case=name,model=model.model,passed=passed,seconds=round(seconds,2),tokens=state["tokens"],
                              partial=state["partial"],rounds=state["round"],usd=round(seconds*rate/3600,5),
                              changed=[f["path"] for f in state["files"]],checks=[(t["command"],t["code"]) for t in state["tests"]])))
        return passed


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("cases",nargs="+",choices=CASES)
    parser.add_argument("--model",choices=MODELS,required=True)
    parser.add_argument("--context",type=int,required=True)
    parser.add_argument("--rate",type=float,required=True)
    parser.add_argument("--dir",type=Path,default=Path.cwd())
    args=parser.parse_args()
    model=LocalModel(args.model,18175,args.context)
    if not model.health():
        raise SystemExit("Model unavailable")
    results=[benchmark(name,model,args.rate,args.dir) for name in args.cases]
    raise SystemExit(0 if all(results) else 1)
