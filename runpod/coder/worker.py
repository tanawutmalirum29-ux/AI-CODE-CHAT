"""Outbound-only worker for /api/developer. Never accepts arbitrary URLs from a job."""
import argparse
import ctypes
import getpass
import json
import os
import re
import signal
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
sys.path.append(str(Path(__file__).resolve().parents[1] / "bridge"))
from gpu_control import pod_job

from agent import Agent
from model import LocalModel, MODELS
from workspace import clone, redact

ROOT=Path(os.environ.get("AICC_LOCAL_ROOT","/opt/aicc"))/"coder"
STOP=threading.Event()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None


class LostLease(Exception):
    pass


class ProtocolError(Exception):
    pass


class PairCodeRejected(ProtocolError):
    pass


class Site:
    def __init__(self,site,secret):
        if not re.fullmatch(r"(?:https://[a-z0-9.-]+|http://127\.0\.0\.1)(?::\d{1,5})?",site):
            raise ValueError("Expected an HTTPS website origin")
        self.url=site+"/api/developer/worker"
        self.secret=secret

    def call(self,action,**kwargs):
        request=urllib.request.Request(self.url,
            json.dumps(dict(action=action,**kwargs),ensure_ascii=False).encode(),
            {"Authorization":"Bearer "+self.secret,"Content-Type":"application/json",
             "User-Agent":"AI-CODE-CHAT-Worker/1.68.1"})
        try:
            with urllib.request.build_opener(NoRedirect).open(request,timeout=100 if action=="finish" else 10) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code==401 and action=="pair":
                raise PairCodeRejected("รหัสจับคู่ไม่ถูกต้อง หมดอายุ หรือใช้แล้ว") from None
            if e.code in (401,404) or (e.code==409 and action=="pulse"):
                raise LostLease from None
            if e.code in (408,429,500,502,503,504):
                raise ConnectionError("Temporary website error") from None
            try:
                detail=json.load(e).get("error","")
            except (OSError,ValueError):
                detail=""
            raise ProtocolError(f"Website HTTP {e.code} "+redact(detail)[:250]) from None


class Run:
    def __init__(self,site,model,job,stop=STOP):
        self.site,self.model,self.job,self.stop=site,model,job,stop
        self.stopped=threading.Event()
        self.closed=threading.Event()
        self.lock=threading.Lock()
        self.buffer=""
        self.deadline=time.monotonic()+job["remainingMs"]/1000

    def log(self,text):
        with self.lock:
            self.buffer=(self.buffer+redact(text))[-6000:]

    def call(self,action,**kwargs):
        with self.lock:
            log=self.buffer
            self.buffer=""
        result=self.site.call(action,id=self.job["id"],lease=self.job["lease"],log=log,**kwargs)
        if "remainingMs" in result:
            self.deadline=min(self.deadline,time.monotonic()+result["remainingMs"]/1000)
        return result

    def cancel(self):
        if self.stopped.is_set() or self.stop.is_set() or time.monotonic()>=self.deadline:
            raise LostLease

    def heartbeat(self):
        while not self.closed.wait(1.5):
            try:
                self.cancel()
                self.call("pulse")
            except Exception:
                self.stopped.set()
                self.model.abort()
                return

    def run(self,root,data,checkout=clone):
        pulse=threading.Thread(target=self.heartbeat,daemon=True)
        pulse.start()
        publishing=False
        try:
            work=checkout(root,self.job,lambda:self.call("archive")["url"],self.cancel)
            agent=Agent(work,self.job,data,self.model,lambda s:self.call("save",data=s),self.log,self.cancel,
                        remaining_seconds=lambda:max(0,self.deadline-time.monotonic()))
            agent.loop()
            self.cancel()
            publishing=True
            self.call("finish")
        except Exception as error:
            try:
                if not publishing and (self.stopped.is_set() or self.stop.is_set() or isinstance(
                        error,(LostLease,ConnectionError,TimeoutError,urllib.error.URLError))):
                    self.call("release")
                else:
                    reason=str(error) if isinstance(error,(ProtocolError,RuntimeError,ValueError)) else type(error).__name__
                    self.call("fail",reason=redact(reason)[:400])
            except Exception:
                # A dropped connection is recovered by lease expiry, never by
                # reusing a stale credential or blindly retrying a GitHub write.
                pass
        finally:
            self.closed.set()
            pulse.join(12)


def pair(site, reuse=False):
    path=ROOT/"connection.json"
    if reuse:
        try:
            existing=json.loads(path.read_text())
            if existing["site"]==site and re.fullmatch(r"[\w-]{43}",existing["secret"]):
                print("ใช้การจับคู่เดิม • ไม่ต้องสร้างรหัสใหม่",flush=True)
                return
        except (OSError,ValueError,KeyError,TypeError):
            pass
    print(f"เปิด {site}/admin/developer แล้วกดสร้างรหัสจับคู่ (ใช้ได้ 10 นาที)", flush=True)
    for attempt in range(3):
        code=getpass.getpass("รหัสใช้ครั้งเดียวจากหน้า นักพัฒนา AI: ").strip()
        try:
            if not re.fullmatch(r"[\w-]{43}",code):
                raise PairCodeRejected("ต้องเป็นรหัสจับคู่ 43 ตัวอักษรจากหน้า นักพัฒนา AI")
            result=Site(site,code).call("pair")
            break
        except PairCodeRejected as error:
            if attempt==2:
                raise
            print(f"{error} • สร้างรหัสใหม่แล้วลองอีกครั้ง", flush=True)
    tmp=path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"site":site,"secret":result["secret"]}))
    tmp.chmod(0o600)
    tmp.replace(path)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--site")
    parser.add_argument("--reuse-pairing",action="store_true")
    parser.add_argument("--model",choices=MODELS)
    parser.add_argument("--port",type=int,default=18175)
    parser.add_argument("--context",type=int)
    parser.add_argument("--gpu")
    parser.add_argument("--health",action="store_true")
    args=parser.parse_args()
    os.umask(0o077)
    if args.site:
        pair(args.site.rstrip("/"),reuse=args.reuse_pairing)
        return
    model=LocalModel(args.model,args.port,args.context)
    if args.health:
        if not model.health():
            sys.exit("Wrong model")
        from model import TOOLS
        messages=[{"role":"user","content":"Call read with path README.md now."}]
        if not model.fits(messages,[TOOLS["read"]]):
            sys.exit("Context too small")
        name,fields,tokens=model.complete(messages,[TOOLS["read"]],lambda:None,max_tokens=96)
        if name!="read" or not fields or fields.get("path")!="README.md" or not tokens:
            sys.exit("Failed streaming tool and token smoke test")
        print("Health OK • OpenAI streaming • tool calling •",tokens,"tokens")
        return
    # Container PID 1 may not reap orphaned descendants of git / bubblewrap.
    # This worker is single-job and has no long-lived child of its own.
    ctypes.CDLL(None).prctl(36,1,0,0,0)  # PR_SET_CHILD_SUBREAPER
    site=Site(**json.loads((ROOT/"connection.json").read_text()))
    for sig in (signal.SIGINT,signal.SIGTERM):
        signal.signal(sig,lambda *_:STOP.set())
    while not STOP.is_set():
        try:
            try:
                while os.waitpid(-1,os.WNOHANG)[0]:
                    pass
            except ChildProcessError:
                pass
            if not model.health():
                raise RuntimeError("Model offline")
            claim=site.call("claim",model=args.model,gpu=args.gpu,context=args.context)
            (ROOT/"online").touch()
            if claim["job"]:
                with pod_job(), tempfile.TemporaryDirectory(dir=ROOT,prefix="job-") as temp:
                    Run(site,model,claim["job"]).run(Path(temp),claim["data"])
                continue
        except LostLease:
            sys.exit("Pair this Pod again")
        except Exception as e:
            print("Worker retry:",type(e).__name__,flush=True)
        STOP.wait(6)


if __name__=="__main__":
    main()
