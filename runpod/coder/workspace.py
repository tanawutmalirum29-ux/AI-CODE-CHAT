"""Create an indexed working copy and keep Git metadata outside model tools."""
import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from sandbox import execute, NETWORK

SECRET = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|sk-)[A-Za-z0-9_-]{16,}|"
                    r"\bAKIA[A-Z0-9]{16}|\bBearer\s+[\w.+=/-]{8,}|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|"
                    r"client[_-]?secret|password|passwd|secret|token)\s*[:=]\s*['\"]?[^\s\",';]+|"
                    r"(?:postgres(?:ql)?|mysql)://[^\s]+@",re.I)
HIDDEN = re.compile(r"(?:\.git|\.env.*|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.gitcredentials|\.git-credentials|"
                    r"id_(?:rsa|ed25519)|.*\.(?:pem|key|p12)|node_modules|__pycache__|\.venv|\.gitmodules|\.gitattributes)",re.I)
GIT_ENV={"PATH":"/usr/bin:/bin","HOME":"/nonexistent","GIT_TERMINAL_PROMPT":"0","GIT_CONFIG_NOSYSTEM":"1",
         "GIT_CONFIG_GLOBAL":"/dev/null","GIT_AUTHOR_NAME":"AICC","GIT_AUTHOR_EMAIL":"agent@localhost",
         "GIT_COMMITTER_NAME":"AICC","GIT_COMMITTER_EMAIL":"agent@localhost"}


def redact(value):
    return SECRET.sub("[REDACTED]",str(value)).replace("\x00","")


def allowed(name,write=False):
    if not name or len(name)>400 or re.search(r"[\\\x00-\x1f\x7f]",name):
        return False
    for part in name.split("/"):
        if part in ("",".","..") or part.strip()!=part or HIDDEN.fullmatch(part) or (write and part.lower()==".github"):
            return False
    return True


def clone(root,job,archive,cancel):
    """No redirects with auth and no token in Git, the filesystem or subprocess logs."""
    repo=job["repository"]
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+",repo) or not re.fullmatch(r"[0-9a-f]{40}",job["base"]):
        raise ValueError("Invalid repository or revision")
    work=root/"src"
    work.mkdir()
    if not job["private"]:
        checkout=root/"original"
        # Fetch a shallow snapshot. If the base has since moved, recover the pinned
        # revision via the same single-use archive path as a private repository.
        cmd=["git","-c","core.hooksPath=/dev/null","clone","--depth=1","--single-branch","--no-tags",
             "--branch",job["branch"],"--","https://github.com/"+repo+".git",str(checkout)]
        code,_=execute(cmd,root,{**GIT_ENV,**NETWORK},cancel,lambda _:None,180,limited=False)
        if code==0 and git(checkout,"rev-parse","HEAD").strip()==job["base"]:
            count=size=0
            for parent,dirs,files in os.walk(checkout,followlinks=False):
                dirs[:]=[d for d in dirs if allowed(d) and not (Path(parent)/d).is_symlink()]
                cancel()
                for f in files:
                    src=Path(parent)/f
                    name=src.relative_to(checkout).as_posix()
                    if not allowed(name) or src.is_symlink() or not src.is_file():
                        continue
                    count+=1
                    size+=src.stat().st_size
                    if count>50000 or size>512<<20:
                        raise ValueError("Workspace limit")
                    (work/name).parent.mkdir(parents=True,exist_ok=True)
                    shutil.copyfile(src,work/name)
            return work
    path=root/"source.zip"
    with urllib.request.urlopen(archive(),timeout=20) as response,path.open("wb") as output:
        while chunk:=response.read(256*1024):
            cancel()
            output.write(chunk)
            if output.tell()>256<<20:
                raise ValueError("Archive limit")
    with zipfile.ZipFile(path) as bundle:
        if bundle.comment.decode()!=job["base"] or len(bundle.filelist)>50000 or sum(i.file_size for i in bundle.filelist)>512<<20:
            raise ValueError("Archive too large or incorrect base")
        for item in bundle.filelist:
            cancel()
            name=item.filename.partition("/")[2]
            if not allowed(name) or (item.external_attr>>16)&0o170000==0o120000:
                continue
            (work/name).parent.mkdir(parents=True,exist_ok=True)
            with bundle.open(item) as src,(work/name).open("xb") as dest:
                shutil.copyfileobj(src,dest)
    return work


def git(work,*args):
    result=subprocess.run(["git","-c","core.hooksPath=/dev/null","-c","maintenance.auto=false",*args],cwd=work,env=GIT_ENV,timeout=30,
                          capture_output=True,check=True)
    return result.stdout.decode("utf8","replace")


class Workspace:
    def __init__(self,work,job,data):
        self.work=work
        self.review=job["mode"]=="review"
        git(work,"init","-q","-b",job["head"])
        git(work,"add","-f","--",".")
        git(work,"commit","-qm","Base "+job["base"],"--allow-empty")
        self.index={}
        self.files={}
        self.base={}
        for path in work.rglob("*"):
            name=path.relative_to(work).as_posix()
            if allowed(name) and path.is_file() and not path.is_symlink():
                self.index[name]=path.stat().st_size
        for file in data.get("files",[]):
            self.write(file["path"],file["content"])

    def overview(self,task):
        terms=set(re.findall(r"[\w-]{3,}",task.lower()))
        def score(name):
            return (-(sum(word in name.lower() for word in terms)+int(name in ("README.md","package.json","pyproject.toml"))),name.count("/"),name)
        listing=sorted(self.index,key=score)
        return str(len(listing))+" files. Relevant paths: "+", ".join(listing[:80])[:1800]

    def read(self,name,start=1):
        if name not in self.index or not allowed(name) or self.index[name]>2<<20:
            raise ValueError("File absent, protected or larger than 2 MiB")
        text=(self.work/name).read_text("utf8")
        if "\0" in text or "-----BEGIN PRIVATE KEY" in text:
            raise ValueError("Protected or binary file")
        lines=text.splitlines(keepends=True)
        return redact("".join(lines[max(0,int(start)-1):int(start)+98]))[:2800]

    def search(self,query,cancel):
        if not isinstance(query,str) or not query.strip():
            raise ValueError("Empty search")
        hits=[]
        for name,size in self.index.items():
            cancel()
            if query.lower() in name.lower():
                hits.append(name)
            if size<=524288:
                try:
                    text=(self.work/name).read_text()
                    if "\0" in text or "PRIVATE KEY-----" in text:
                        continue
                    for i,line in enumerate(text.splitlines(),1):
                        if query.lower() in line.lower():
                            hits.append(f"{name}:{i} {line[:180]}")
                        if len(hits)>=25:
                            break
                except UnicodeError:
                    pass
            if len(hits)>=25:
                break
        return redact("\n".join(hits) or "No matches")[:2800]

    def write(self,name,content,old=None):
        if self.review or not allowed(name,True) or not isinstance(content,str) or "\0" in content:
            raise ValueError("Forbidden path or review mode")
        file=self.work/name
        if not file.resolve().is_relative_to(self.work) or file.is_symlink() or self.index.get(name,0)>262144:
            raise ValueError("Unsafe or oversized file")
        original=file.read_bytes().decode() if file.exists() else None
        if original is not None and (SECRET.search(original) or "\0" in original):
            raise ValueError("Protected file")
        if old:
            if not original or original.count(old)!=1:
                raise ValueError("old must match exactly once")
            content=original.replace(old,content,1)
        if original==content or SECRET.search(content) or len(content.encode())>262144:
            raise ValueError("No change, secret detected or file too large")
        self.base.setdefault(name,original)
        files={**self.files,name:content}
        if content==self.base[name]:
            files.pop(name)
        if len(files)>40 or len(json.dumps(files,ensure_ascii=False).encode())>1000000:
            raise ValueError("Checkpoint limit")
        file.parent.mkdir(parents=True,exist_ok=True)
        # Publish the final content in a single rename in the same directory.
        with tempfile.NamedTemporaryFile(dir=file.parent,delete=False) as out:
            temp=Path(out.name)
            try:
                out.write(content.encode("utf8"))
                out.flush()
                os.fsync(out.fileno())
                if file.exists():
                    temp.chmod(file.stat().st_mode & 0o777)
                temp.replace(file)
            finally:
                temp.unlink(missing_ok=True)
        self.files=files
        self.index[name]=file.stat().st_size
        git(self.work,"--literal-pathspecs","add","-f","--",name)
        if name in ("package.json","package-lock.json") and (self.work.parent/"deps").exists():
            shutil.rmtree(self.work.parent/"deps")
        return f"Wrote {name} ({self.index[name]} bytes)"

    def diff(self):
        return redact(git(self.work,"diff","--cached","--no-ext-diff","--no-textconv","--no-renames"))
