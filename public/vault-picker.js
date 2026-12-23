// Same-origin, session-protected requests only. Never persist media, prompts or credentials here.
(() => {
  const api = '/api/studio/vault/';
  const MiB = 1048576;
  const size = n => n >= 1e9 ? (n/1e9).toFixed(2)+' GB' : n >= MiB ? (n/MiB).toFixed(1)+' MiB' : Math.ceil(n/1024)+' KB';
  const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem('vault.'+key)) ?? fallback; } catch { return fallback; } };
  const save = (key, value) => { try { localStorage.setItem('vault.'+key,JSON.stringify(value)); } catch {} };
  const date = new Intl.DateTimeFormat('th-TH',{day:'numeric',month:'short',year:'2-digit'});
  const tabs = {all:'ทั้งหมด',image:'รูปภาพ',video:'วิดีโอ',albums:'อัลบั้ม',favorites:'รายการโปรด',recent:'ใช้ล่าสุด'};
  const label = {reference:'ภาพอ้างอิง',face:'ใบหน้าต้นทาง',target:'ไฟล์เป้าหมาย',mask:'มาสก์',chat:'ส่งให้ AI วิเคราะห์'};
  const url = (id,part) => api+encodeURIComponent(id)+'/'+part;
  const element = (tag,cls,text) => {
    const el=document.createElement(tag);
    if (cls) el.className=cls;
    if (text) el.textContent=text;
    return el;
  };
  function button(text,action,cls='',name='') {
    const el=element('button',cls,text);
    el.type='button';
    if (name) { el.setAttribute('aria-label',name); el.title=name; }
    el.onclick=action;
    return el;
  }
  function modal(title,cls='') {
    const dialog=element('dialog','iv '+cls);
    dialog.setAttribute('aria-label',title);
    document.body.append(dialog);
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    return dialog;
  }
  const note = error => error?.name==='TimeoutError' ? 'การเชื่อมต่อหมดเวลา กรุณาลองใหม่' :
    error?.name==='TypeError' ? 'การเชื่อมต่อล้มเหลว กรุณาลองใหม่' : error.message;
  async function json(path,signal,body) {
    const timeout=AbortSignal.timeout?.(60000);
    const deadline=signal && timeout && AbortSignal.any ? AbortSignal.any([signal,timeout]) : signal || timeout;
    const r=await fetch(api+path,{cache:'no-store',signal:deadline,...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    const data=await r.json().catch(()=>null);
    deadline?.throwIfAborted();
    if (r.status===401) throw Error('สิทธิ์หมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
    if (!r.ok || !data) throw Error(data?.error || 'การเชื่อมต่อล้มเหลว');
    return data;
  }
  // A busy response is emitted only after rollback. Never replay an archive,
  // unknown POST outcome, auth failure or an unrelated 409.
  async function transfer(path,body,signal,progress,onRetry,attempt=0) {
    const r=await fetch(path,{method:'POST',signal,cache:'no-store',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json','Accept':'application/x-ndjson'}});
    if (r.status===401) throw Error('สิทธิ์หมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง');
    if (!r.headers.get('content-type')?.includes('application/x-ndjson')) {
      const data=await r.json().catch(()=>null);
      signal.throwIfAborted();
      if (onRetry && r.status===409 && data?.code==='STUDIO_MEDIA_BUSY' && attempt<2) {
        const seconds=Math.max(2**attempt,Number(r.headers.get('retry-after'))||0);
        if(seconds<=5){
          signal.throwIfAborted();
          onRetry(attempt+1);
          await new Promise((resolve,reject)=>{
            const cancel=()=>{clearTimeout(timer);reject(signal.reason);};
            const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},seconds*1000+Math.random()*200);
            signal.addEventListener('abort',cancel,{once:true});
          });
          return transfer(path,body,signal,progress,onRetry,attempt+1);
        }
      }
      if (!r.ok || !data) throw Error(data?.error || 'การส่งไฟล์ล้มเหลว (HTTP '+r.status+')');
      return data;
    }
    let pending='';
    const reader=r.body.getReader(), decoder=new TextDecoder();
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        pending+=decoder.decode(value,{stream:true});
        const lines=pending.split('\n'); pending=lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const msg=JSON.parse(line);
          if (msg.error) throw Error(msg.error);
          if (msg.result) return msg.result;
          if (Number.isFinite(msg.percent)) progress(msg.percent);
        }
      }
      throw Error('การเชื่อมต่อขาดหาย กรุณาลองใหม่');
    } finally { reader.releaseLock(); }
  }
  async function albums(signal) {
    const all=[], cursors=new Set();
    let cursor='';
    do {
      const page=await json('albums?cursor='+encodeURIComponent(cursor),signal);
      all.push(...page.items);
      cursor=page.cursor;
      if (cursor && cursors.has(cursor)) throw Error('โหลดอัลบั้มต่อไม่ได้');
      cursors.add(cursor);
    } while (cursor);
    return all;
  }
  function choose(title,choices) {
    const dialog=modal(title,'iv-small');
    dialog.append(element('h2','',title));
    for (const [text,act] of choices) dialog.append(button(text,()=>{dialog.close();act();},'iv-source'));
    dialog.append(button('ยกเลิก',()=>dialog.close(),'iv-cancel'));
    dialog.showModal();
  }
  function preview(row,select,reason) {
    const dialog=modal('ดูตัวอย่าง','iv-preview');
    const video=row.mime.startsWith('video/');
    const player=element(video?'video':'img');
    const caption=element('span','',row.name);
    const bar=element('div','iv-row');
    const status=element('div','iv-msg',reason);
    const pick=button('เลือกไฟล์นี้',()=>{select();dialog.close();},'iv-main');
    pick.disabled=!!reason;
    bar.append(caption,pick,button('ปิด',()=>dialog.close()));
    if (video) { player.controls=true; player.playsInline=true; player.preload='metadata'; }
    else player.alt=row.name;
    const load=()=>{ player.src=url(row.id,'file'); };
    player.onerror=()=>{
      status.replaceChildren('ดูตัวอย่างไม่ได้ ตรวจสอบสิทธิ์หรือรูปแบบไฟล์ ',button('ลองอีกครั้ง',load));
    };
    player[video?'onloadedmetadata':'onload']=()=>{
      row.width=player.videoWidth || player.naturalWidth;
      row.height=player.videoHeight || player.naturalHeight;
      if (video && Number.isFinite(player.duration)) row.duration=player.duration;
      caption.textContent=row.name+' · '+details(row);
    };
    dialog.onclose=()=>{
      player.onerror=null;
      if (video) player.pause();
      player.removeAttribute('src');
      if (video) player.load();
    };
    dialog.append(bar,player,status);
    dialog.showModal(); load();
  }
  function details(row) {
    const info=[size(row.sizeBytes)];
    if (row.width && row.height) info.push(row.width+'×'+row.height);
    if (row.duration) info.push(Math.floor(row.duration/60)+':'+String(Math.floor(row.duration%60)).padStart(2,'0'));
    return info.join(' · ');
  }

  function destination(id) {
    return new Promise((resolve,reject)=>{
      const d=modal('บันทึกเข้า Image Vault','iv-small'), ctl=new AbortController();
      const select=element('select'), message=element('div','iv-msg','กำลังโหลดอัลบั้ม…');
      select.dataset.native='1';
      select.setAttribute('aria-label','อัลบั้มปลายทาง');
      select.add(new Option('คลังหลัก',''));
      const confirm=button(id?'บันทึก':'เปิดบันทึกอัตโนมัติ',submit,'iv-main');
      const retry=button('ลองอีกครั้ง',load);
      retry.hidden=true;
      let value=null, sending=false;
      async function load() {
        retry.hidden=true;
        try {
          const list=await albums(ctl.signal);
          for (const a of list) select.add(new Option(a.name,a.id));
          const last=read('destination','');
          if (list.some(a=>a.id===last)) select.value=last;
          message.textContent='';
        } catch(e) { message.textContent=note(e); retry.hidden=false; }
      }
      async function submit() {
        confirm.disabled=select.disabled=true;
        try {
          const album=select.value;
          if (id) {
            // The gallery button owns this file's progress. Once confirmed,
            // release the modal so other images can still be managed.
            sending=true;
            d.close();
            const data=await transfer('/api/studio/media/'+encodeURIComponent(id)+'/archive',{album},ctl.signal);
            if (!data.ok || data.id!==id) throw Error('ไม่ได้รับการยืนยันจากคลังภาพ');
            value=data;
          } else value={enabled:true,album};
          save('destination',album);
          if (sending) resolve(value); else d.close();
        } catch(e) {
          if (sending) reject(Error(note(e)));
          else { message.textContent=note(e); confirm.textContent='ลองอีกครั้ง'; }
        }
        finally { confirm.disabled=select.disabled=false; }
      }
      d.append(element('h2','','บันทึกเข้า Image Vault'),element('span','','เลือกอัลบั้มปลายทาง'),select,message,retry,confirm,button('ยกเลิก',()=>d.close()));
      d.onclose=()=>{ if (!sending) { ctl.abort(); resolve(value); } };
      d.showModal(); void load();
    });
  }

  function create({button:openButton,space,context}) {
    let refreshing=false;
    async function refresh() {
      if (refreshing) return;
      refreshing=true;
      space.textContent='กำลังเชื่อมต่อ Image Vault…';
      try {
        const j=await json('storage');
        space.textContent=j.remainingBytes ? 'R2 เหลือ '+size(j.remainingBytes)+' จาก '+size(j.limitBytes) : 'พื้นที่ R2 เต็ม';
      } catch (e) { space.textContent=note(e); }
      finally { refreshing=false; }
    }
    const auto=element('input'); auto.type='checkbox';
    const control=element('label','iv-auto');
    control.append(auto,' เก็บสำเนาในแกลเลอรีอัตโนมัติ');
    openButton.parentNode.append(control);
    auto.checked=read('auto',{}).enabled===true;
    auto.onchange=async()=>{
      const option=auto.checked ? await destination() : null;
      auto.checked=!!option;
      save('auto',option || {});
    };
    const autoSave=()=>auto.checked ? read('auto',{}) : undefined;

    function open(slot='reference') {
      if (slot==='swap') return choose('เลือกช่องสำหรับ Image Vault',[
        ['ใบหน้าต้นทาง',()=>open('face')],['ไฟล์เป้าหมาย',()=>open('target')]
      ]);
      const options=context(slot);
      if (!options) return;
      // Settings saves replace provider objects. Snapshot the destination by value,
      // then recheck slot capacity and file security limits after each transfer.
      const destinationKey=({threadId,kind,provider})=>JSON.stringify([
        threadId,kind,provider?.id,provider?.type,provider?.baseUrl || provider?.base || ''
      ]);
      const originalKey=destinationKey(options);
      const d=modal('Image Vault','iv-browser');
      d.innerHTML=`
        <div class="iv-head iv-row"><div><h2>Image Vault</h2><small></small></div><button type="button" aria-label="ปิดคลัง">✕</button></div>
        <nav class="iv-tabs" aria-label="หมวดหมู่สื่อ"></nav>
        <div class="iv-controls iv-row"><input type="search" placeholder="ค้นหาชื่อไฟล์" aria-label="ค้นหาชื่อไฟล์" autocomplete="off">
          <select data-native="1" aria-label="เรียงลำดับ"><option value="new">ใหม่สุด</option><option value="old">เก่าสุด</option><option value="big">ใหญ่สุด</option><option value="small">เล็กสุด</option></select>
        </div>
        <div class="iv-album iv-row" hidden><select data-native="1" aria-label="อัลบั้ม"></select><button type="button">＋ อัลบั้ม</button></div>
        <div class="iv-scroll"><div class="iv-grid"></div><div class="iv-end"><button type="button">โหลดเพิ่ม</button></div></div>
        <div class="iv-msg" role="status"></div>
        <div class="iv-foot iv-row"><span></span><button type="button">ยกเลิก</button><button type="button" class="iv-main">ยืนยัน</button></div>`;
      const $=selector=>d.querySelector(selector);
      const status=$('.iv-msg'), grid=$('.iv-grid'), scroll=$('.iv-scroll'), more=$('.iv-end button');
      const search=$('input'), sort=$('.iv-controls select'), album=$('.iv-album select');
      const confirm=$('.iv-main'), selected=new Map(), completed=new Map();
      const favorites=new Set(read('favorites',[])), recent=read('recent',[]);
      const lifetime=new AbortController();
      // The emergency lock replaces the entire document without a dialog close.
      const detached=new MutationObserver(()=>{
        if(!d.isConnected){
          lifetime.abort(); page?.abort(); observer?.disconnect(); pending.clear(); detached.disconnect();
        }
      });
      detached.observe(document,{childList:true});
      let tab=read('tab','all'), page, list=[], cursor=null, busy=false, loading=false, maxImport=128*MiB;
      let limit=48, restoring=read('scroll',0), retry=null, policy, policyFor, timer;
      if (!Object.hasOwn(tabs,tab)) tab='all';
      $('.iv-head small').textContent=label[slot]+' · '+space.textContent;
      $('.iv-head button').onclick=$('.iv-foot button').onclick=()=>d.close();
      function count() {
        $('.iv-foot span').textContent=policy?.max ? 'เลือก '+selected.size+' / '+policy.max : policy?.note || 'กำลังโหลด…';
        confirm.disabled=busy || !selected.size;
      }
      function problem(row,limits=policy) {
        if (!limits?.max) return limits?.note || 'ยังไม่รองรับการแนบไฟล์';
        if (!limits.types.includes(row.mime)) return 'ไฟล์ไม่รองรับในช่องนี้';
        const bytes=row.mime.startsWith('video/') ? 128*MiB : limits.maxBytes;
        const max=Math.min(bytes,slot==='chat' && maxImport===24*MiB ? 8*MiB : maxImport);
        if ((row.sizeBytes ?? row.size)>max) return 'ขนาดไฟล์นี้เกิน '+size(max)+' ต่อไฟล์';
        return '';
      }
      function toggle(row) {
        if (busy || problem(row)) return;
        if (selected.has(row.id)) selected.delete(row.id);
        else {
          if (policy.max===1) selected.clear();
          if (selected.size>=policy.max) { status.textContent='เลือกได้สูงสุด '+policy.max+' ไฟล์'; return; }
          const total=[...selected.values()].reduce((s,m)=>s+m.sizeBytes,row.sizeBytes);
          if (slot==='chat' && total>(maxImport===24*MiB?8:24)*MiB) { status.textContent='ภาพรวมกันมีขนาดเกินกำหนด';return; }
          selected.set(row.id,row);
        }
        status.textContent=policy.note || 'พร้อมใช้งาน';
        for (const tile of grid.children) mark(tile);
        count();
      }
      function mark(tile) {
        const n=[...selected.keys()].indexOf(tile.dataset.id);
        tile.querySelector('.iv-pick').setAttribute('aria-pressed',String(n>=0));
        tile.querySelector('.iv-check').textContent=n>=0 ? String(n+1) : '';
      }
      // Native lazy loading can still start dozens of authenticated thumbnail
      // requests at once. Keep bandwidth and database sessions free for imports.
      const pending=new Set();
      let inFlight=0;
      const observer=typeof IntersectionObserver==='function' ? new IntersectionObserver(entries=>{
        for(const {target,isIntersecting} of entries){
          if(isIntersecting && target.isConnected && !target.hasAttribute('src'))pending.add(target);
          else pending.delete(target);
        }
        pump();
      },{root:scroll,rootMargin:'180px'}) : null;
      function pump(){
        while(d.isConnected && d.open && !busy && inFlight<4 && pending.size){
          const img=pending.values().next().value;
          pending.delete(img);
          if(!img.isConnected)continue;
          observer.unobserve(img);
          inFlight++;
          img.onload=img.onerror=event=>{
            img.onload=img.onerror=null;
            if(event.type==='error')missingThumb(img);
            inFlight--; pump();
          };
          img.src=img.dataset.src;
        }
      }
      function missingThumb(img){
        if(img.parentElement)img.parentElement.title='ไม่มีภาพย่อหรือโหลดไม่สำเร็จ กดดูตัวอย่างเพื่อเปิดต้นฉบับ';
        img.remove();
      }
      function tile(row) {
        const el=element('article','iv-tile');
        el.dataset.id=row.id;
        const reason=problem(row);
        const pick=button('',()=>toggle(row),'iv-pick','เลือก '+row.name);
        pick.disabled=!!reason;
        const video=row.mime.startsWith('video/');
        const frame=element('span','iv-frame',video?'▶':'▧');
        const thumb=element('img');
        thumb.alt=''; thumb.decoding='async';
        if(observer){
          thumb.dataset.src=url(row.id,'thumbnail');
          observer.observe(thumb);
        }else{
          thumb.loading='lazy'; thumb.onerror=()=>missingThumb(thumb);
          thumb.src=url(row.id,'thumbnail');
        }
        frame.append(thumb,element('span','iv-check'));
        const meta=element('small','',details(row));
        pick.append(frame,element('strong','',row.name),meta);
        if (row.createdAt) pick.append(element('small','',date.format(row.createdAt)));
        if (reason) pick.append(element('small','iv-reason',reason));
        const fav=button('',()=>{
          favorites.has(row.id) ? favorites.delete(row.id) : favorites.add(row.id);
          save('favorites',[...favorites]); update();
          if (tab==='favorites') render();
        },'iv-star','รายการโปรด '+row.name);
        function update() {
          fav.textContent=favorites.has(row.id)?'★':'☆';
          fav.setAttribute('aria-pressed',String(favorites.has(row.id)));
        }
        update();
        const view=button(video?'▶ ดูวิดีโอ':'ขยาย',()=>{
          preview(row,()=>{ if (!selected.has(row.id)) toggle(row); },reason);
          d.addEventListener('focusin',()=>{meta.textContent=details(row);},{once:true});
        },'iv-see','ดูตัวอย่าง '+row.name);
        el.append(pick,fav,view); mark(el);
        return el;
      }
      let visible=[], albumReady=false;
      const cards=new Map();
      function render() {
        const term=search.value.trim().toLocaleLowerCase();
        visible=list.filter(row=>(!term || row.name.toLocaleLowerCase().includes(term)) &&
          (tab==='favorites' ? favorites.has(row.id) : tab==='recent' ? recent.includes(row.id) :
            (tab==='image'||tab==='video') ? row.mime.startsWith(tab+'/') : true));
        const comparators={
          new:(a,b)=>tab==='recent' ? recent.indexOf(a.id)-recent.indexOf(b.id) : b.createdAt-a.createdAt,
          old:(a,b)=>a.createdAt-b.createdAt, big:(a,b)=>b.sizeBytes-a.sizeBytes, small:(a,b)=>a.sizeBytes-b.sizeBytes
        };
        visible.sort(comparators[sort.value]);
        const keep=scroll.scrollTop;
        grid.replaceChildren(...visible.slice(0,limit).map(row=>{
          if (!cards.has(row.id)) cards.set(row.id,tile(row));
          const node=cards.get(row.id); mark(node); return node;
        }));
        more.hidden=!cursor && visible.length<=limit;
        scroll.scrollTop=restoring || keep;
        if (restoring && (scroll.scrollTop>=restoring-1 || more.hidden)) restoring=0;
        if (!busy && !retry) status.textContent=loading ? 'กำลังโหลดคลังภาพ…' :
          !visible.length ? 'ไม่พบไฟล์ในหมวดนี้' : (policy.note || 'พร้อมใช้งาน')+' · '+visible.length+' รายการ';
        count();
      }
      function errorMessage(error,again) {
        retry=again;
        status.replaceChildren(note(error)+' ',button('ลองอีกครั้ง',()=>{retry=null;void again();}));
      }
      async function load(reset=false) {
        if (busy || (!reset && loading)) return;
        if (reset) {
          page?.abort(); page=new AbortController();
          observer?.disconnect(); pending.clear();
          cursor=null; list=[]; limit=48; cards.clear(); grid.replaceChildren();
          retry=null;
        }
        const signal=page.signal;
        loading=true; more.disabled=true;
        status.textContent='กำลังโหลดคลังภาพ…';
        try {
          if (tab==='albums' && !albumReady) {
            const names=await albums(signal);
            if (signal.aborted) return;
            album.replaceChildren(new Option('เลือกอัลบั้ม',''),...names.map(a=>new Option(a.name,a.id)));
            const last=read('album','');
            album.value=names.some(a=>a.id===last)?last:(names[0]?.id || '');
            albumReady=true;
          }
          if (tab==='albums' && !album.value) { status.textContent='เลือกหรือสร้างอัลบั้ม';more.hidden=true;return; }
          const seen=new Set();
          do {
            const query=new URLSearchParams({cursor:cursor||''});
            if (tab==='albums') query.set('album',album.value);
            const data=await json('items?'+query,signal);
            if (signal.aborted) return;
            list.push(...data.items);
            maxImport=data.maxImportBytes || 128*MiB;
            cursor=data.cursor;
            if (cursor && seen.has(cursor)) throw Error('โหลดหน้าถัดไปไม่ได้');
            seen.add(cursor);
            // Show the first album page while continuing the metadata-only scan
            // for global sort/search. Never wait for all thumbnails to select.
            if (cursor && tab==='albums' && !grid.children.length) render();
          } while (cursor && (search.value.trim() || sort.value!=='new' || ['recent','favorites','albums'].includes(tab)));
          loading=false;
          render();
          requestAnimationFrame(advance);
        } catch(e) {
          if (!signal.aborted) errorMessage(e,()=>load(!list.length));
        } finally {
          if (!signal.aborted) { loading=false; more.disabled=false; }
        }
      }
      function advance() {
        if (!d.open || loading || busy || retry || more.hidden) return;
        if (!restoring && scroll.scrollTop+scroll.clientHeight<scroll.scrollHeight-120) return;
        if (visible.length>limit) { limit+=48; render(); requestAnimationFrame(advance); }
        else if (cursor) void load();
      }
      function changeTab(key,initial=false) {
        if (busy || !policy) return;
        tab=key;
        if (!initial) { position=restoring=0; scroll.scrollTop=0; }
        for (const b of $('.iv-tabs').children) b.setAttribute('aria-pressed',String(b.dataset.tab===key));
        $('.iv-album').hidden=key!=='albums';
        void load(true);
      }
      for (const [key,name] of Object.entries(tabs)) {
        const tabButton=button(name,()=>changeTab(key));
        tabButton.dataset.tab=key;
        $('.iv-tabs').append(tabButton);
      }
      album.onchange=()=>{ save('album',album.value); changeTab(tab); };
      $('.iv-album button').onclick=()=>{
        const form=modal('สร้างอัลบั้ม','iv-small');
        const input=element('input'), error=element('small');
        input.placeholder='ชื่ออัลบั้ม'; input.maxLength=80;
        const submit=button('สร้าง',async()=>{
          if (!input.value.trim()) return;
          submit.disabled=true;
          try {
            const created=await json('albums',lifetime.signal,{name:input.value.trim()});
            save('album',created.id); albumReady=false; form.close(); changeTab('albums');
          } catch(e) { error.textContent=note(e); }
          finally { submit.disabled=false; }
        },'iv-main');
        form.append(element('h2','','สร้างอัลบั้ม'),input,error,submit,button('ยกเลิก',()=>form.close()));
        form.showModal();
      };
      function filter() {
        restoring=scroll.scrollTop=0; limit=48;
        if (cursor && !loading) void load(); else if (policy) render();
      }
      search.oninput=()=>{ clearTimeout(timer); timer=setTimeout(filter,220); };
      sort.onchange=filter;
      more.onclick=()=>{ if (visible.length>limit) {limit+=48; render();} else void load(); };
      let position=restoring;
      scroll.onscroll=()=>{ if (d.open) position=scroll.scrollTop; advance(); };
      function validate(rows) {
        const current=context(slot);
        let reason='';
        if (!current || destinationKey(current)!==originalKey) {
          reason='แชท โหมด หรือผู้ให้บริการเปลี่ยนแล้ว กรุณาเปิดคลังในแชทที่ต้องการ';
        } else if (options.model!==current.model &&
            (options.modelSelection===undefined || current.modelSelection!==options.modelSelection)) {
          reason='เลือกโมเดลใหม่แล้ว กรุณาเปิดคลังอีกครั้งเพื่อยืนยันปลายทาง';
        } else {
          const latest=policyFor(current);
          if (!latest.max) reason=latest.note || 'แนบไฟล์ครบแล้ว';
          else if (rows.length>latest.max) reason='ตอนนี้แนบเพิ่มได้สูงสุด '+latest.max+' ไฟล์';
          else reason=rows.map(row=>problem(row,latest)).find(Boolean);
        }
        if (!reason) return current;
        throw Object.assign(Error(reason),{code:'VAULT_SELECTION_CHANGED'});
      }
      async function commit() {
        if (busy || !selected.size) return;
        busy=true; count(); retry=null;
        const signal=lifetime.signal;
        status.textContent='กำลังเตรียมไฟล์…';
        try {
          const rows=[...selected.values()];
          const result=[];
          for (const [i,row] of rows.entries()) {
            validate(rows);
            const text='กำลังส่งไฟล์ '+(i+1)+'/'+rows.length;
            status.textContent=text;
            if (!completed.has(row.id)) {
              const saved=slot==='chat' ? {vaultId:row.id,...row} :
                await transfer(url(row.id,'import'),{slot},
                  AbortSignal.any && AbortSignal.timeout ? AbortSignal.any([signal,AbortSignal.timeout(180000)]) : signal,
                  n=>{status.textContent=text+' · '+n+'%';},
                  attempt=>{status.textContent=text+' · รอ Studio บันทึกข้อมูล ลองใหม่ '+attempt+'/2';});
              if (!saved?.id || !policy.types.includes(saved.mime)) throw Error('ข้อมูลไฟล์ไม่ถูกต้อง');
              completed.set(row.id,{...saved,name:row.name});
            }
            result.push(completed.get(row.id));
          }
          signal.throwIfAborted();
          if(!d.isConnected || !d.open)return;
          // The thread or the catalog may have changed during a slow import.
          validate(result).onUse(result);
          save('recent',[...new Set([...selected.keys(),...recent])].slice(0,80));
          d.close();
        } catch(e) {
          if (signal.aborted) return;
          if (e.code==='VAULT_SELECTION_CHANGED') {
            // A stale destination can never be fixed by retrying the same selection.
            d.close();
            const notice=modal('Image Vault','iv-small');
            notice.append(element('p','iv-msg',note(e)),button('ตกลง',()=>notice.close(),'iv-main'));
            notice.showModal();
          } else errorMessage(e,commit);
        }
        finally { busy=false; count(); pump(); }
      }
      confirm.onclick=commit;
      d.onclose=()=>{
        detached.disconnect(); lifetime.abort(); page?.abort(); clearTimeout(timer);
        observer?.disconnect(); pending.clear();
        save('scroll',position); save('tab',tab);
        if (tab==='albums' && album.value) save('album',album.value);
      };
      d.showModal();
      status.textContent='กำลังเชื่อมต่อ Image Vault…';
      more.hidden=confirm.disabled=true;
      import('/studio-utils.mjs').then(({vaultInputs})=>{
        if (!d.open) return;
        policyFor=target=>vaultInputs({slot,used:target.used,paint:target.kind==='paint'});
        policy=policyFor(options); count(); changeTab(tab,true);
      }).catch(e=>errorMessage(e,()=>{d.close();open(slot);}));
      void refresh().then(()=>{ $('.iv-head small').textContent=label[slot]+' · '+space.textContent; });
    }
    openButton.onclick=()=>open(context().slot);
    const source=(slot,input)=>choose('แนบ'+label[slot],[
      ['จากอุปกรณ์',()=>input.click()],['จาก Image Vault',()=>open(slot)]
    ]);
    return {open,source,refresh,autoSave,archive:destination};
  }
  window.VaultPicker={create};
})();
