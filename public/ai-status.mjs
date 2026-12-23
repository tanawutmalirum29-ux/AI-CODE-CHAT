// Probe only visible paired servers. Having a saved key is not proof of liveness.
export function watchAI(getProviders,onChange) {
  const active = new Set(), probes = new WeakMap();
  async function update() {
    if (document.hidden || window.AdminLock?.leaving) return;
    for (const el of document.querySelectorAll('[data-ai-status]')) {
      if (!el.getClientRects().length || active.has(el)) continue;
      const p = getProviders().find(item => item.pairedAI && item.id === el.dataset.aiStatus);
      if (!p) continue;
      const show = (text,ok=false) => {
        el.textContent = text;
        el.classList.toggle('ok',ok);
      };
      if (p.retiredMali) { show('เลิกใช้แล้ว · เลือกมะลิ Qwen4 Prompt บน RunPod'); continue; }
      if (!p.hasKey) { show('ตัดการเชื่อมต่อแล้ว'); continue; }
      if (!navigator.onLine) { show('Offline'); continue; }
      if (!['Online','Offline'].includes(el.textContent)) show('กำลังตรวจ…');
      active.add(el);
      const {id,type,baseUrl} = p;
      let check=probes.get(p);
      if (!check) {
        check=fetch('/api/models',{method:'POST',redirect:'error',cache:'no-store',
        headers:{'content-type':'application/json'},signal:AbortSignal.timeout(26000),
        body:JSON.stringify({provider:{id,type,baseUrl}})})
          .then(r => r.ok ? r.json() : null).finally(()=>probes.delete(p));
        probes.set(p,check);
      }
      void check.then(catalog => {
          const online = catalog && catalog.models?.length > 0;
          if (online && el.isConnected && getProviders().includes(p) &&
              JSON.stringify(p.models)!==JSON.stringify(catalog.models)) {
            p.models = catalog.models;
            p.studioModelMetadata = catalog.modelDetails;
            if (!p.models.includes(p.model)) p.model = p.models[0];
            onChange?.();
          }
          show(online ? 'Online' : 'Offline',online);
        }).catch(()=>show('Offline')).finally(()=>active.delete(el));
    }
  }
  for (const event of ['online','offline','hashchange','pageshow']) window.addEventListener(event,()=>setTimeout(update,0));
  document.addEventListener('visibilitychange',update);
  setInterval(update,30000);
  return update;
}
