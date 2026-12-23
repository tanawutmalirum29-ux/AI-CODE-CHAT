// This panel belongs to the active chat. It stores no content in localStorage.
const number=value=>Number(value||0).toLocaleString('th-TH');
const labels={normal:'ปกติ',prepare:'เตรียมย่อ',compact:'ย่อประวัติ',organize:'จัดบริบท',rebuild:'จัดบริบทใหม่'};
const types={goal:'เป้าหมาย',constraint:'ข้อกำหนด',decision:'การตัดสินใจ',event:'เหตุการณ์',task:'งาน',issue:'ปัญหา',note:'บันทึก'};
const $=id=>document.getElementById(id);

export function contextMeter({api,read,commit,compact,busy,toast}) {
  let used=[];
  const dialog=$('contextDialog'), status=$('memoryStatus');
  const button=$('contextToggle');
  function paint(notes) {
    if (notes) used=notes;
    const {state,unavailable}=read(), m=state?.meter;
    button.textContent=m?'บริบท ≈ '+number(m.usedPercent)+'% · '+number(m.inputEstimate)+' / '+number(m.context):'บริบทและความจำ';
    button.classList.toggle('tight',m?.usedPercent>=80);
    $('contextDetail').textContent=m ?
      'ประมาณ '+number(m.inputEstimate)+' จาก '+number(m.context)+' โทเคน'+(m.estimated?' (ขีดจำกัดประมาณ)':'')+
      ' · สำรองคำตอบ '+number(m.reserve)+' · '+labels[m.stage]+' · ย่อแล้ว '+number(state.count)+' ครั้ง'+
      ' · ลดลงประมาณ '+number(m.saved)+' โทเคน · เรียกคืน '+number(m.sources.length)+' รายการ ('+number(m.memoryTokens)+' โทเคน)' :
      'ย่อแล้ว '+number(state?.count)+' ครั้ง · จะแสดงจำนวนโทเคนเมื่อส่งข้อความ';
    $('contextUsage').value=Math.min(100,m?.usedPercent||0);
    $('contextUsage').hidden=!m;
    $('contextCompact').disabled=busy() || unavailable || !read().history.length;
    $('contextForget').disabled=busy() || unavailable || !state;
    $('contextNotes').textContent=used.length ? used.map(r=>r.source+' · '+r.note).join('\n') :
      m?.sources?.length?'แหล่งที่ใช้ล่าสุด '+m.sources.join(', '):'ยังไม่มีการดึงความจำมาใช้';
    $('contextTask').textContent=state?.checkpoint?[state.checkpoint.plan,...state.checkpoint.items].join('\n'):'ยังไม่มีจุดบันทึกเครื่องมือ';
    if (unavailable) status.textContent='อ่านความจำที่เข้ารหัสไม่ได้ ระบบยังเก็บข้อมูลเดิมไว้';
    if (dialog.open && !dialog.contains(document.activeElement?.closest?.('.memory-row')||null)) rows();
  }
  function rows() {
    const {state,history}=read();
    const list=$('memoryRows'), filter=$('memorySearch').value.trim().toLowerCase();
    list.replaceChildren();
    for (const row of state?.rows||[]) {
      if (filter && !row.note.toLowerCase().includes(filter)) continue;
      const item=document.createElement('div');
      item.className='memory-row';
      const label=document.createElement('summary'), source=document.createElement('details'), original=document.createElement('pre');
      label.textContent=(types[row.kind]||'บันทึก')+' · เปิดต้นฉบับ #'+row.source;
      source.ontoggle=()=>{original.textContent=source.open ? history[row.source-1]?.text||'ไม่มีข้อความ' : '';};
      source.append(label,original);
      const field=document.createElement('textarea');
      field.rows=2;
      field.maxLength=520;
      field.value=row.note;
      field.setAttribute('aria-label','บันทึก #'+row.source);
      const save=document.createElement('button'), del=document.createElement('button');
      save.textContent='บันทึก'; del.textContent='ลบความจำ';
      save.className=del.className='g';
      save.disabled=del.disabled=field.disabled=busy();
      save.onclick=()=>action(async()=>{
        if (!field.value.trim()) throw Error('ใช้ปุ่มลบหากไม่ต้องการบันทึกนี้');
        await commit({...state,rows:state.rows.map(r=>r===row?{...r,note:field.value.trim(),edited:true}:r)});
      });
      del.onclick=()=>action(()=>commit({...state,rows:state.rows.filter(r=>r!==row),
        omitted:[...new Set([...state.omitted,row.source])]}));
      item.append(source,field,save,del);
      list.append(item);
    }
    if (!list.childElementCount) list.textContent=filter?'ไม่พบบันทึก':'ยังไม่มีข้อมูลที่ย่อ';
  }
  let pending=false;
  async function action(fn) {
    if (pending || busy()) return;
    pending=true;
    status.textContent='กำลังบันทึก…';
    try {
      const message=await fn();
      used=[];
      status.textContent=message||'บันทึกแล้ว';
      paint();
      rows();
    } catch(error) { status.textContent=error.message; }
    finally { pending=false; }
  }
  $('contextClose').onclick=()=>dialog.close();
  $('memorySearch').oninput=rows;
  $('contextCompact').onclick=()=>action(compact);
  $('contextForget').onclick=()=>action(async()=>{
    const {state,history}=read();
    if (!window.confirm('ลบความจำและจุดบันทึกของห้องนี้ โดยเก็บประวัติแชทต้นฉบับไว้หรือไม่')) return 'ยังไม่ได้ลบ';
    await commit({...state,rows:[],checkpoint:null,omitted:[],mutedThrough:history.length,meter:null,count:0});
    return 'ลบความจำห้องแล้ว ประวัติเดิมยังอยู่';
  });
  $('memoryUserSave').onclick=()=>action(async()=>{
    const result=await api('context/user',{method:'PUT',body:JSON.stringify({notes:$('memoryUser').value})});
    $('memoryUser').value=result.notes;
    return result.notes?'บันทึกความต้องการส่วนตัวแล้ว':'ลบความต้องการส่วนตัวแล้ว';
  });
  button.onclick=async()=>{
    status.textContent='';
    $('memorySearch').value='';
    $('memoryUser').value='';
    $('memoryUserSave').disabled=$('memoryUser').disabled=true;
    paint();
    rows();
    dialog.showModal();
    try {
      const result=await api('context/user');
      if (!dialog.open) return;
      $('memoryUser').value=result.notes;
      $('memoryUserSave').disabled=$('memoryUser').disabled=!!busy();
    } catch(error) {toast(error.message);}
  };
  return {paint,reset:()=>{dialog.close();used=[];paint();}};
}
