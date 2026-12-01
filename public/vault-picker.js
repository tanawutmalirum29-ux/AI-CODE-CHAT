/* Admin-only picker: all requests go through same-origin Studio session routes. */
(() => {
  function create({button,space,request,onImport}) {
    const fmt=n=>(n/1e9).toFixed(2)+' GB';
    let refreshInFlight=false;
    async function refresh(){if(refreshInFlight)return;refreshInFlight=true;try{const j=await request('storage');space.textContent=j.remainingBytes===0?'Cloud เต็ม':`เหลือ ${fmt(j.remainingBytes)} / ${fmt(j.limitBytes)}`;space.title=`ใช้ไป ${fmt(j.usedBytes)}`;}catch{space.textContent='ตรวจพื้นที่ Cloud ไม่ได้';}finally{refreshInFlight=false;}}
    const dialog=document.createElement('dialog');dialog.className='vault-dialog';dialog.setAttribute('aria-label','คลังภาพ Cloud');
    const head=document.createElement('div');head.className='vault-head';const title=document.createElement('strong');title.textContent='คลังภาพ Cloud';const close=document.createElement('button');close.type='button';close.textContent='ปิด';head.append(title,close);
    const note=document.createElement('p');note.textContent='เลือกภาพเพื่อคัดลอกกลับมาใช้เป็นภาพอ้างอิง ไม่ลบไฟล์บน Cloud';
    const list=document.createElement('div');list.className='vault-list';const status=document.createElement('p');status.setAttribute('role','status');const more=document.createElement('button');more.type='button';more.textContent='โหลดเพิ่ม';more.hidden=true;dialog.append(head,note,list,status,more);document.body.append(dialog);
    let cursor=null,busy=false,loading=false;
    function itemButton(row) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'vault-item';
      el.disabled = !row.mime.startsWith('image/');
      if (!el.disabled) {
        const img = document.createElement('img');
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.width = img.height = 64;
        img.onerror = () => img.remove();
        img.src = '/api/studio/vault/' + encodeURIComponent(row.id) + '/thumbnail';
        el.append(img);
      }
      el.append(document.createTextNode(`${row.name || row.id} · ${row.mime} · ${(Number(row.sizeBytes)/1048576).toFixed(1)} MiB`));
      el.onclick = async () => {
        if (busy || loading) return;
        busy = true;
        el.disabled = true;
        status.textContent = 'กำลังนำภาพกลับ…';
        try { await onImport(row); dialog.close(); }
        catch (error) { status.textContent = error.message; }
        finally { busy = false; el.disabled = false; }
      };
      return el;
    }
    async function page(reset){if(loading||busy)return;loading=true;more.disabled=true;try{if(reset){cursor=null;list.replaceChildren();}status.textContent='กำลังโหลด…';const j=await request('items'+(cursor?'?cursor='+encodeURIComponent(cursor):''));for(const row of j.items||[]) list.append(itemButton(row));cursor=j.cursor;more.hidden=!cursor;status.textContent=list.children.length?'':'ไม่มีไฟล์ในคลัง';}catch(e){status.textContent=e.message;}finally{loading=false;more.disabled=false;}}
    close.onclick=()=>dialog.close();more.onclick=()=>page(false);button.onclick=()=>{if(!dialog.open){dialog.showModal();void refresh();void page(true);}};
    return {refresh};
  }
  window.VaultPicker={create};
})();
