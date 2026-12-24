"""Local llama-server OpenAI tool stream. No arbitrary provider URL or API key."""
import http.client
import json
import os
import re
from pathlib import Path

MODELS = {"qwen3-coder-next-80b":"Qwen3-Coder-Next 80B",
          "qwen3-coder-30b":"Qwen3-Coder-30B-A3B-Instruct",
          "qwen25-coder-14b":"Qwen2.5-Coder-14B-Instruct"}


def tool(name, description, required, **fields):
    props = {k:{"type":"string","description":v} for k,v in fields.items()}
    return {"type":"function","function":{"name":name,"description":description,
            "parameters":{"type":"object","properties":props,"required":required.split(),"additionalProperties":False}}}


TOOLS = {
    "plan":tool("plan","Set the architecture and concrete subtasks before working.","architecture steps",
                architecture="Brief design",steps="One subtask per line"),
    "read":tool("read","Inspect a file or list relevant paths (use . for the project index).","path",
                path="Relative path",start="First line, starting at 1"),
    "search":tool("search","Find literal code or filenames.","query",query="Literal substring"),
    "write":tool("write","Create a file, replace full content, or replace one exact old substring.","path content",
                 path="Relative file path",content="New content or replacement, no markdown",old="Optional unique text to replace"),
    "write_chunk":tool("write_chunk","Stage one exact segment of a large text file. Wait for next offset. Only end replaces the real file.","path offset content part",
        path="Relative path",offset="Decimal UTF-8 byte offset, first 0, then use returned value",
        content="Next segment only, no fences",part="more or end"),
    "run":tool("run","Run a sandbox command. Read errors and fix the source if it fails.","command",
               command="npm ci, npm install, npm test, npm run build/lint/check, node --test, node --check file.js, node file.js, python3 file.py, python3 -m unittest"),
    "diff":tool("diff","Inspect the cumulative Git diff.",""),
    "finish":tool("finish","Submit after verification. Review mode only reports findings.","summary risks",
                  summary="What changed or findings with paths",risks="Remaining work, errors and limitations")
}


class LocalModel:
    def __init__(self, model, port, context):
        self.model, self.port, self.context = model, port, context
        self.connection = None
        self._budget_cache = (None, None)
        # The installer reports the actual /props window after GPU fit.
        # Grow the active working budget inside that allocation, never resize
        # or assume the training length of a partially offloaded model.
        self.window = min(context, 8192)
        self.headers={"Content-Type":"application/json"}
        if key_file:=os.getenv("AICC_CODER_KEY_FILE"):
            self.headers["Authorization"]="Bearer "+Path(key_file).read_text().strip()

    def abort(self):
        conn = self.connection
        if conn and conn.sock:
            try:
                conn.sock.shutdown(2)
            except OSError:
                pass

    def request(self, route, body=None, timeout=60):
        conn=http.client.HTTPConnection("127.0.0.1",self.port,timeout=timeout)
        self.connection=conn
        try:
            conn.request("POST" if body is not None else "GET",route,
                         json.dumps(body,ensure_ascii=False).encode() if body is not None else None,
                         self.headers)
            response=conn.getresponse()
            if response.status!=200:
                raise ValueError("llama-server HTTP "+str(response.status))
            return json.load(response)
        finally:
            conn.close()
            self.connection=None

    def health(self):
        return (self.request("/health",timeout=5).get("status")=="ok" and
                any(a["id"]==self.model for a in self.request("/v1/models",timeout=5)["data"]))

    def payload(self,messages,tools):
        if self.model!="qwen25-coder-14b":
            return {"messages":messages,"tools":tools,"tool_choice":"required","parallel_tool_calls":False}
        # The 14B GGUF can emit <tools> as ordinary prose with the native
        # template. A grammar guarantees one typed action, never eval or regex.
        functions=[t["function"] for t in tools]
        choices=[{"type":"object","properties":{"name":{"const":f["name"]},"arguments":f["parameters"]},
                  "required":["name","arguments"],"additionalProperties":False} for f in functions]
        guidance='\nChoose one tool. Compact JSON only {"name":"...","arguments":{...}}. Available tools:\n'
        for f in functions:
            params=f["parameters"]
            fields=[k+("?" if k not in params["required"] else "") for k in params["properties"]]
            guidance+=f["name"]+"("+",".join(fields)+") "+f["description"]+"\n"
        messages=[dict(m) for m in messages]
        if messages[0]["role"]!="system":
            messages.insert(0,{"role":"system","content":""})
        messages[0]["content"]+=guidance
        return {"messages":messages,"response_format":{"type":"json_schema",
                "json_schema":{"name":"action","strict":True,"schema":{"oneOf":choices}}}}

    def remaining(self,payload):
        key=json.dumps(payload,ensure_ascii=False)
        if key==self._budget_cache[0]:
            return self._budget_cache[1]
        text=self.request("/apply-template",{k:v for k,v in payload.items() if k!="response_format"})["prompt"]
        count=len(self.request("/tokenize",{"content":text,"parse_special":True})["tokens"])
        self._budget_cache=(key,self.context-count-96)
        return self._budget_cache[1]

    def fits(self,messages,tools):
        used = self.context - self.remaining(self.payload(messages,tools))
        reserve = min(3072, self.context//3)
        while used + reserve >= self.window and self.window < self.context:
            self.window = min(self.context, self.window * 2)
        return used + reserve < self.window

    def complete(self,messages,tools,cancel,max_tokens=None):
        payload=self.payload(messages,tools)
        remaining=self.remaining(payload)
        if remaining<1:
            raise ValueError("No room for model output")
        body={"model":self.model,**payload,
              "temperature":0.1,"max_tokens":min(max_tokens or remaining,remaining),
              "stream":True,"stream_options":{"include_usage":True}}
        conn=http.client.HTTPConnection("127.0.0.1",self.port,timeout=180)
        self.connection=conn
        try:
            cancel()
            conn.request("POST","/v1/chat/completions",json.dumps(body,ensure_ascii=False).encode(),
                         self.headers)
            reply=conn.getresponse()
            if reply.status!=200:
                raise ValueError("llama-server HTTP "+str(reply.status))
            name=args=content=""
            finished=limited=False
            usage=None
            for raw in reply:
                cancel()
                if not raw.startswith(b"data:"):
                    continue
                raw=raw[5:].strip()
                if raw==b"[DONE]":
                    break
                packet=json.loads(raw)
                if packet.get("usage"):
                    usage=packet["usage"].get("total_tokens")
                for choice in packet.get("choices",[]):
                    if choice.get("finish_reason") == "length":
                        limited=True
                    if choice.get("finish_reason") in ("stop","tool_calls"):
                        finished=True
                    content+=choice["delta"].get("content") or ""
                    for call in choice["delta"].get("tool_calls",[]):
                        if call.get("index",0)!=0:
                            continue
                        fn=call.get("function",{})
                        name+=fn.get("name") or ""
                        args+=fn.get("arguments") or ""
                        if len(args)>262144:
                            raise ValueError("Tool call too large")
            try:
                if limited:
                    # Discard *all* partial arguments, including valid JSON
                    # with a missing terminal tool frame.
                    writing=name in ("write","write_chunk") or re.match(
                        r'^\s*\{\s*"name"\s*:\s*"write(?:_chunk)?"',content)
                    return "__length__","write" if writing else None,usage
                if not finished:
                    return "",None,usage
                if "response_format" in body:
                    action=json.loads(content)
                    return action["name"],action["arguments"],usage
                parsed=json.loads(args)
            except ValueError:
                parsed=None
            return name,parsed,usage
        finally:
            conn.close()
            self.connection=None
