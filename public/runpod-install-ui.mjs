import {runpodProfiles} from './runpod-profiles.mjs';

export function installCommand(id,storage,context=8192) {
  if (!runpodProfiles.has(id) || !['','global','network','local'].includes(storage)) throw Error('ตัวเลือกไม่ถูกต้อง');
  const mali=['duo','qwen4'].includes(id);
  if (mali && (!Number.isInteger(context) || context<4096 || context>1048576))
    throw Error('เลือกจำนวนโทเคน 4,096–1,048,576 ภายในขีดจำกัดโมเดลและ VRAM');
  if (id==='coder48' && ![8192,16384,32768].includes(context)) throw Error('Coder48 รองรับ 8K, 16K หรือ 32K');
  const arg=(mali||id==='coder48') && context!==8192 ? '--context='+context+' ' : '';
  return 'curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | '+
    'bash -s -- --qr --local '+arg+id;
}

export function mountPodInstall() {
  const el=id=>document.getElementById('podInstall'+id);
  for (const [value,[name]] of runpodProfiles) el('Model').add(new Option(name,value));
  el('Model').value='image';
  function updateCommand() {
    const mali=['duo','qwen4'].includes(el('Model').value);
    const next=el('Model').value==='coder48';
    for(const opt of el('Context').options) opt.disabled=next && !['8192','16384','32768'].includes(opt.value);
    if(next && el('Context').selectedOptions[0]?.disabled) el('Context').value='8192';
    const custom=el('Context').value==='custom';
    el('Context').parentElement.hidden=!mali&&!next;
    el('Tokens').parentElement.hidden=!mali || !custom;
    try {
      const n=custom ? el('Tokens').valueAsNumber : Number(el('Context').value);
      el('Command').value=installCommand(el('Model').value,el('Storage').value,n);
      el('Copy').disabled=false;
    } catch (err) {
      el('Command').value=err.message;
      el('Copy').disabled=true;
    }
    el('Copy').textContent='คัดลอกคำสั่ง';
  }
  el('Model').onchange=el('Storage').onchange=el('Context').onchange=el('Tokens').oninput=updateCommand;
  updateCommand();
  for(const prefix of ['']) {
    const button=el(prefix+'Copy'), command=el(prefix+'Command');
    button.onclick=async()=>{
      try { await navigator.clipboard.writeText(command.value); button.textContent='คัดลอกแล้ว'; }
      catch { command.select(); button.textContent='เลือกข้อความแล้ว กดคัดลอก'; }
    };
  }
}
