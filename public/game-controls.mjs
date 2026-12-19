import {shotsOf,storyGraph} from './game-story.mjs';

export function gameControls({$,esc,json,btn,input,area,select,modal,uid,draft,save,media}) {
  const label=node=>(node.name||'ไม่มีชื่อ')+' · '+node.id;
  const choices=(nodes,value,empty)=>{
    const options=nodes.map(node=>[node.id,label(node)]);
    if (value && !options.some(([id])=>id===value)) options.unshift([value,'ไม่พบ · '+value]);
    return [['',empty],...options];
  };
  function storyView(story) {
    const graph=storyGraph(story),all=shotsOf(story);
    const edges=new Map(all.map(s=>[s.id,[]]));
    for (const edge of graph.edges) edges.get(edge.from).push(edge);
    const nodes=story.chapters.map(c=>`<section class="panel">
      <div class="row"><h3>${esc(c.name)}</h3><div class="row">${btn('chapter','แก้บท',c.id,'mini')}${btn('newScene','＋ ฉาก',c.id,'mini')}</div></div>
        ${c.scenes.map(s=>`<div class="scene-title row"><strong>${esc(s.name)}</strong>${btn('scene','แก้ฉาก',s.id,'mini')}</div>
        ${Object.keys(s.when||{}).length?`<code>${esc(json(s.when))}</code>`:''}
        ${s.shots.map(shot=>`<div class="graph-node"><div>${btn('edit',shot.name||shot.id,shot.id)}<code>${esc(shot.id)}</code></div>
          <div>${edges.get(shot.id).map(e=>`<div class="row"><span>${esc(e.label)} →</span>
          ${btn('pick',all.find(target=>target.id===e.to)?.name||e.to,e.to,'mini')}</div>`).join('')||'<span class="good">จบเส้นทาง</span>'}</div></div>`).join('')}`).join('')}
    </section>`).join('');
    return `<section class="panel">
      <div class="row"><h2>Story Graph</h2>${btn('check','ตรวจบทและไฟล์จริง')}</div>
      <p class="${graph.issues.length?'bad':'good'}">${esc(graph.issues.join(' · ')||'ตรวจเส้นทางแล้ว ไม่มีลิงก์ขาด')}</p>
      <div class="row">${btn('storyInfo','ชื่อเกมและตัวแปร')+btn('chapter','＋ เพิ่มบท')+btn('source','แก้บท ฉาก และเงื่อนไข JSON','','mini')}</div>
      <pre>${esc(json(story.variables||{}))}</pre></section>`+nodes;
  }
  function structure(action,id) {
    const data=draft(),story=data.story;
    if (action==='storyInfo') return modal('รายละเอียดเกม',input('ชื่อเกม','name',story.title)+
      area('รูปแบบงานภาพ','style',story.style)+area('ค่าเริ่มต้นของตัวแปร JSON','variables',json(story.variables||{})),f=>{
        Object.assign(story,{title:f.name,style:f.style,variables:JSON.parse(f.variables)});return save(data);
      });
    const chapter=action==='chapter',creating=action==='newScene'||!id;
    const owner=story.chapters.find(c=>c.id===id || c.scenes.some(s=>s.id===id));
    const node=creating?{id:uid(),name:''}:chapter?owner:owner.scenes.find(s=>s.id===id);
    const kind=chapter?'บท':'ฉาก';
    modal((creating?'เพิ่ม':'แก้ไข')+kind,`<code>${esc(node.id)}</code>`+input('ชื่อ'+kind,'name',node.name)+
      (chapter?'':area('เงื่อนไขเข้าฉาก JSON','when',json(node.when||{}),3))+
      (creating?input('ชื่อช็อตแรก','shot','ช็อตแรก')+area('คำบรรยาย','text','',3):''),f=>{
        node.name=f.name||kind;
        if (!chapter) node.when=JSON.parse(f.when);
        if (creating) {
          const shot={id:uid(),name:f.shot,type:'Text',text:f.text,assets:[],choices:[]};
          if (chapter) {
            node.scenes=[{id:uid(),name:'ฉากแรก',shots:[shot]}];story.chapters.push(node);
          } else {node.shots=[shot];owner.scenes.push(node);}
        }
        return save(data);
      });
  }
  function installChoices(story,shot) {
    let index=0;
    const nodes=shotsOf(story);
    const add=choice=>{
      const n=index++,row=document.createElement('section'),prefix='option_'+n+'_';
      row.className='panel';
      row.innerHTML=`<div class="two">${input('ข้อความตัวเลือก',prefix+'label',choice.label)}
        ${select('ไปยังช็อต',prefix+'to',choices(nodes,choice.to,'เลือกปลายทาง'),choice.to)}</div>
        <details><summary>เงื่อนไขและผลลัพธ์</summary>
        ${[['when','ต้องมีค่าตรงกัน'],['set','กำหนดค่า'],['add','เพิ่มหรือลดค่า']].map(([key,title])=>area(title+' · '+key,prefix+key,json(choice[key]||{}),2)).join('')}</details>
        <button type="button" class="mini">ลบตัวเลือก</button>`;
      row.querySelector('button').onclick=()=>row.remove();
      row.read=f=>{
        const c={...choice,label:f[prefix+'label'],to:f[prefix+'to']};
        for(const k of ['when','set','add']) c[k]=JSON.parse(f[prefix+k]);
        return c;
      };
      $('#options').append(row);
    };
    shot.choices.forEach(add);
    $('#addOption').onclick=()=>add({});
    return f=>Array.from($('#options').children,node=>node.read(f));
  }
  const descriptions={
    characters:{name:'ชื่อ',appearance:'รูปลักษณ์และใบหน้า',hair:'ทรงผม',age:'อายุ',height:'ส่วนสูง',outfit:'เครื่องแต่งกาย',personality:'บุคลิก',voice:'น้ำเสียง',relationships:'ความสัมพันธ์',expressions:'สีหน้า',references:'ต้นแบบ'},
    locations:{name:'ชื่อ',layout:'ผังฉาก',props:'วัตถุสำคัญ',time:'เวลา',weather:'สภาพอากาศ',light:'แสง',references:'ต้นแบบ'}
  };
  function bibleView(story) {
    return `<div class="panel"><h2>Character &amp; World Bible</h2><p>${esc(story.style)}</p>${btn('storyInfo','กำหนดรูปแบบงานภาพ')}</div>`+
      Object.keys(descriptions).map(key=>`<div class="panel"><div class="row"><h3>${key==='characters'?'ตัวละคร':'สถานที่'}</h3>
        <div class="row">${btn('record','＋ เพิ่ม',key)+btn('bible','แก้ไข JSON',key,'mini')}</div></div>
        ${story[key].map(v=>`<div class="bio"><div class="row"><strong>${esc(v.name)}</strong>${btn('record','แก้ไข',key+':'+v.id,'mini')}</div>
          <code>${esc(v.id)}</code><p>${esc(Object.entries(v).filter(([k,val])=>!['name','id'].includes(k)&&val!=='').map(([k,val])=>(descriptions[key][k]||k)+' · '+(typeof val==='string'?val:json(val))).join('\n'))}</p></div>`).join('')}
      </div>`).join('');
  }
  function record(ref) {
    const [key,id]=ref.split(':'),data=draft(),list=data.story[key];
    const node=list.find(v=>v.id===id)||{};
    const used=shotsOf(data.story).filter(s=>id && s[key==='characters'?'character':'location']===id);
    const fields=Object.entries(descriptions[key]);
    modal(key==='characters'?'ข้อมูลตัวละคร':'ข้อมูลสถานที่',
      (id?`<code>${esc(id)}</code><p>มีผลกับ ${esc(used.map(label).join(', ')||'ยังไม่มีช็อตที่ใช้')}</p>`:input('ID','id',uid()))+
      fields.map(([k,title])=>typeof node[k]==='object'?area(title+' JSON',k,json(node[k]),3):input(title,k,node[k])).join(''),f=>{
        for(const [k] of fields) {
          if (typeof node[k]==='object') node[k]=JSON.parse(f[k]);
          else if (f[k]!=='' || Object.hasOwn(node,k)) node[k]=f[k];
        }
        if (!id) {node.id=f.id;list.push(node);}
        return save(data);
      });
  }
  function compare(asset) {
    const options=asset.versions.map(v=>[String(v.version),'v'+v.version+(v.version===asset.selected?' · ใช้อยู่':'')]);
    const latest=asset.versions.at(-1).version,other=asset.selected!==latest && asset.selected || asset.versions.at(-2).version;
    modal('เปรียบเทียบ · '+asset.id,`<div class="two">${['left','right'].map((key,i)=>`<div>
      ${select('เวอร์ชัน',key,options,String(i?latest:other))}<div id="${key}Panel" class="asset"></div></div>`).join('')}</div>`);
    for (const key of ['left','right']) {
      const picker=$('[name='+key+']');
      picker.onchange=()=>{
        const v=media(asset.id,Number(picker.value)),panel=$('#'+key+'Panel');
        const tag=v.mime.startsWith('image/')?'img':v.mime.startsWith('audio/')?'audio':'video';
        const node=document.createElement(tag);node.src=v.path;node.controls=true;
        const info=document.createElement('pre');
        info.textContent=json({width:v.width,height:v.height,seconds:v.seconds,hash:v.hash,job:v.job,commit:v.commit});
        panel.replaceChildren(node,info);
      };
      picker.onchange();
    }
  }
  return {choices,storyView,structure,installChoices,bibleView,record,compare};
}
