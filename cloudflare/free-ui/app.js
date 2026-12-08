'use strict';
const $=id=>document.getElementById(id);
let providers=[],chat=null,busy=false;
async function api(path,method='GET',body){
  const response=await fetch('/api'+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  const result=await response.json().catch(()=>({error:'เซิร์ฟเวอร์ตอบกลับไม่ถูกต้อง'}));
  if(!response.ok)throw Error((result.error||'HTTP '+response.status)+(typeof result.code==='string'&&/^DB_[A-Z_]+$/.test(result.code)?' ('+result.code+')':''));
  return result;
}
function option(select,id,label){const o=document.createElement('option');o.value=id;o.textContent=label;select.append(o);}
function current(){return providers.find(p=>p.id===$('provider').value);}
function status(s){$('status').textContent=s||'';}
function setBusy(value){busy=value;for(const id of ['send','loadModels','deleteProvider','newChat','logout','provider','model','preset','key'])$(id).disabled=value;for(const button of document.querySelectorAll('#keyForm button,#history button'))button.disabled=value;}
function renderModels(){const p=current(),s=$('model');s.replaceChildren();option(s,'','— เลือกโมเดล —');for(const model of p?.models||[])option(s,model,model);s.value=p?.model||'';}
async function settings(preferred){const old=preferred||$('provider').value;const data=await api('/settings');providers=data.providers;$('preset').replaceChildren();for(const p of data.presets)option($('preset'),p.id,p.name);$('provider').replaceChildren();for(const p of providers)option($('provider'),p.id,p.name+' · '+(p.model||'ยังไม่เลือกโมเดล'));if(providers.some(p=>p.id===old))$('provider').value=old;renderModels();}
function showChat(value){chat=value;$('chatTitle').textContent=chat?.title||'แชทใหม่';const box=$('messages');box.replaceChildren();for(const m of chat?.messages||[]){const div=document.createElement('div');div.className='message '+m.role;const name=document.createElement('strong');name.textContent=m.role==='user'?'คุณ':'AI';const text=document.createElement('div');text.textContent=m.content;div.append(name,text);if(m.role==='assistant'){const copy=document.createElement('button');copy.textContent='คัดลอกคำตอบ';copy.onclick=async()=>{try{await navigator.clipboard.writeText(m.content);copy.textContent='คัดลอกแล้ว';}catch{status('คัดลอกไม่สำเร็จ');}};div.append(copy);}box.append(div);}box.scrollTop=box.scrollHeight;}
async function history(){const data=await api('/chats');$('history').replaceChildren();for(const c of data){const button=document.createElement('button');button.textContent=c.title;button.onclick=()=>task(async()=>showChat(await api('/chats/'+c.id)));$('history').append(button);}}
async function task(fn){if(busy)return;setBusy(true);status('');try{await fn();}catch(e){status(e.message);}finally{setBusy(false);}}
async function boot(){try{const me=await api('/me');$('login').hidden=me.loggedIn;$('app').hidden=!me.loggedIn;$('logout').hidden=!me.loggedIn;if(me.loggedIn){await settings();await history();showChat(null);}}catch(e){$('loginError').textContent=e.message;}}
$('loginForm').onsubmit=async e=>{e.preventDefault();const button=e.currentTarget.querySelector('button');button.disabled=true;$('loginError').textContent='';try{await api('/auth/admin/login','POST',{password:$('password').value});$('password').value='';await boot();}catch(err){$('loginError').textContent=err.message;}finally{button.disabled=false;}};
$('logout').onclick=()=>task(async()=>{await api('/auth/logout','POST',{});location.reload();});
$('keyForm').onsubmit=e=>{e.preventDefault();task(async()=>{const p=await api('/providers','POST',{preset:$('preset').value,key:$('key').value});$('key').value='';await settings(p.id);status('บันทึกคีย์แล้ว กดโหลดโมเดล');});};
$('provider').onchange=renderModels;
$('loadModels').onclick=()=>task(async()=>{const p=current();if(!p)throw Error('บันทึก Provider ก่อน');status('กำลังโหลดรายการโมเดล…');await api('/providers/'+p.id+'/models','POST',{});await settings(p.id);status('โหลดโมเดลแล้ว กรุณาเลือกโมเดล');});
$('model').onchange=()=>task(async()=>{const p=current(),model=$('model').value;if(!p||!model){renderModels();return;}await api('/providers/'+p.id,'PATCH',{model});await settings(p.id);status('บันทึกโมเดลแล้ว');});
$('deleteProvider').onclick=()=>task(async()=>{const p=current();if(!p)return;if(!confirm('ลบคีย์ของ Provider นี้?'))return;await api('/providers/'+p.id,'DELETE');await settings();});
$('newChat').onclick=()=>{if(!busy){showChat(null);status('');}};
$('chatForm').onsubmit=e=>{e.preventDefault();task(async()=>{const p=current(),message=$('message').value;if(!p?.model)throw Error('เลือกโมเดลก่อน');status('กำลังรอ AI ตอบ…');const result=await api('/chat','POST',{providerId:p.id,chatId:chat?.id||null,message,system:$('system').value});$('message').value='';showChat(result);status('บันทึกแชทแล้ว');await history();});};
boot();
