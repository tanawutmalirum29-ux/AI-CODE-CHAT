// Shared screenplay format. Media IDs are derived from permanent record IDs,
// never from the current position in a scene or in the final cut.
export const validId=id=>typeof id==='string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) && !Object.hasOwn(Object.prototype,id);
export const shots=film=>film.episodes.flatMap(e=>e.scenes.flatMap(s=>s.shots));
export const views={front:'ด้านหน้า',side:'ด้านข้าง',body:'เต็มตัว',face:'สีหน้า'};
export const selected=(assets,key)=>assets[key]?.versions.find(v=>v.version===assets[key].selected && v.approved);
export function outdated(assets,id,video=selected(assets,'video-'+id)) {
  const image=selected(assets,'image-'+id);
  return !!video && (video.source!==image?.hash || video.sourceVersion!==image?.version);
}
export const lineTemplate={id:'L1',character:'',text:'',start:0,end:2,tone:'',delivery:'',speed:1,pitch:0,pause:0};
export const shotTemplate={
  id:'SH1',title:'ช็อตแรก',location:'',time:'',seconds:6,characters:[],costumes:[],action:'',
  camera:'Medium shot',movement:'',lighting:'',mood:'',sound:'',continuity:'',
  imagePrompt:'',videoPrompt:'',voicePrompt:'',soundPrompt:'',lines:[]
};
export const characterTemplate={id:'CHR-001',name:'',role:'',age:'',build:'',personality:'',appearance:'',
  voiceId:'',voice:'',pace:'',language:'ไทย',prompt:''};
export const locationTemplate={id:'LOC-001',name:'',description:'',prompt:''};
export const costumeTemplate={id:'CST-001',name:'',character:'',description:'',prompt:''};
export const cutTemplate={shotId:'SH1',trim:0,voice:1,sound:0.6,music:0.3,fade:0,caption:'',include:true};
export function emptyMovie(id,title) {
  return {id,title,genre:'',language:'ไทย',minutes:20,story:'',style:'',characters:[],locations:[],costumes:[],
    episodes:[{id:'EP1',title:'ตอนที่ 1',scenes:[{id:'SC1',title:'ฉากที่ 1',shots:[structuredClone(shotTemplate)]}]}],
    timeline:[{...cutTemplate}]};
}
export function sampleMovie(id='gate-of-dawn') {
  const m=emptyMovie(id,'ประตูสู่รุ่งอรุณ');
  m.genre='แฟนตาซี • ผจญภัย';
  m.style='Cinematic fantasy, warm amber light, deep teal shadows, 35mm film';
  m.story='มะลิต้องนำเมล็ดแสงกลับเข้าเมืองก่อนที่ดวงอาทิตย์จะขึ้นเป็นครั้งสุดท้าย';
  m.characters=[{...characterTemplate,name:'มะลิ',age:'22',role:'ตัวละครหลัก',build:'สูง 160 ซม.',personality:'สุภาพ กล้าหาญ',
    appearance:'ผมดำถักเปีย',voiceId:'voice_mali_01',voice:'นุ่มนวล',pace:'ปานกลาง',prompt:'Mali, a young adult Thai woman with a long black braid'}];
  m.locations=[{...locationTemplate,name:'ประตูเมือง',description:'กำแพงหินยามรุ่งสาง',prompt:'An old sandstone city gate at dawn'}];
  m.costumes=[{...costumeTemplate,name:'ชุดเดินทาง',character:'CHR-001',prompt:'Weathered teal cloak with brass clasp'}];
  const scene=m.episodes[0].scenes[0];
  scene.title='การเดินทางเริ่มต้น';
  const base={...shotTemplate,location:'LOC-001',time:'เช้าตรู่',lighting:'แสงเช้า',sound:'ลมยามเช้า',soundPrompt:'Soft morning wind, distant market ambience'};
  const mali={...base,characters:['CHR-001'],costumes:['CST-001'],continuity:'ชุดเดินทางสีเขียว',mood:'กังวล'};
  scene.shots=[
    {...base,title:'เปิดเมือง',camera:'Wide shot',movement:'Pan right',action:'หมอกจางเหนือเมือง',imagePrompt:'Medieval city skyline above a sea of fog, golden sunrise, wide shot.',videoPrompt:'Pan slowly right as the mist clears.'},
    {...mali,id:'SH2',title:'มะลิเดินเข้าประตู',action:'มะลิเดินเข้าหาทหาร',movement:'Dolly in',imagePrompt:'Mali approaches a guard at the city gate, medium shot, golden rim light.',videoPrompt:'Mali takes two slow steps forward, camera dollies in.'},
    {...mali,id:'SH3',title:'บทสนทนา',action:'มะลิเงยหน้าขึ้นถาม',camera:'Close-up',imagePrompt:'Close-up portrait of Mali looking up, slightly worried.',videoPrompt:'Mali raises her head and speaks hesitantly.',voicePrompt:'Gentle Thai voice, slightly nervous.',lines:[{...lineTemplate,character:'CHR-001',start:0.5,end:3.2,text:'เราเข้าไปข้างในได้ไหมคะ',tone:'ลังเล'}]}
  ];
  m.timeline=scene.shots.map(s=>({...cutTemplate,shotId:s.id}));
  return m;
}

function range(n,min,max) {
  if (!Number.isFinite(n) || n<min || n>max) throw Error('ใช้ตัวเลขในช่วง '+min+' ถึง '+max);
}
function fields(template,data) {
  if (!data || typeof data!=='object' || Array.isArray(data)) throw Error('ข้อมูลไม่ครบ');
  return Object.fromEntries(Object.entries(template).map(([key,initial])=>{
    const value=data[key]??initial;
    if (Array.isArray(initial)) {
      if (!Array.isArray(value)) throw Error('ตรวจรายการ '+key);
    } else if (typeof value!==typeof initial || (typeof value==='string' && value.length>(key==='story'?300000:12000)))
      throw Error('ตรวจข้อมูล '+key);
    return [key,value];
  }));
}
export function normalizeMovie(data) {
  const ids=new Set();
  function record(template,item) {
    if (!validId(item?.id) || ids.has(item.id)) throw Error('ID ซ้ำหรือไม่ถูกต้อง '+String(item?.id).slice(0,64));
    ids.add(item.id);
    return fields(template,item);
  }
  const film=fields(emptyMovie('',''),data);
  if (!validId(film.id) || !film.title.trim() || film.title.length>160 || !film.language.trim()) throw Error('ตรวจรหัส ชื่อเรื่อง และภาษา');
  range(film.minutes,0.01,1440);
  film.characters=film.characters.map(c=>record(characterTemplate,c));
  film.locations=film.locations.map(l=>record(locationTemplate,l));
  film.costumes=film.costumes.map(c=>record(costumeTemplate,c));
  function check(list,id) {
    if (!validId(id) || !list.some(item=>item.id===id)) throw Error('ไม่พบรายการอ้างอิง '+id);
  }
  for (const c of film.costumes) if (c.character) check(film.characters,c.character);
  film.episodes=film.episodes.map(raw=>{
    const ep=record({id:'',title:'',scenes:[]},raw);
    ep.scenes=ep.scenes.map(src=>{
      const scene=record({id:'',title:'',shots:[]},src);
      scene.shots=scene.shots.map(row=>{
        const s=record(shotTemplate,row);
        if (s.location) check(film.locations,s.location);
        for (const id of s.characters) check(film.characters,id);
        for (const id of s.costumes) check(film.costumes,id);
        range(s.seconds,0.1,600);
        s.lines=s.lines.map(item=>{
          const l=record(lineTemplate,item);
          if (l.character) check(film.characters,l.character);
          range(l.start,0,600); range(l.end,l.start+0.001,600);
          range(l.speed,0.25,4);range(l.pitch,-24,24);range(l.pause,0,60);
          return l;
        });
        return s;
      });
      return scene;
    });
    return ep;
  });
  const all=shots(film);
  if (!all.length || all.length>3000 || film.episodes.some(e=>!e.scenes.length || e.scenes.some(s=>!s.shots.length))) throw Error('แต่ละตอนต้องมีฉากและช็อต รวม 1–3,000 ช็อต');
  const remaining=new Set(all.map(s=>s.id));
  film.timeline=film.timeline.map(row=>{
    const c=fields(cutTemplate,row);
    if (!remaining.delete(c.shotId)) throw Error('ตรวจช็อตบน Timeline '+c.shotId);
    range(c.trim,0,600);range(c.fade,0,10);
    for (const k of ['voice','music','sound']) range(c[k],0,3);
    return c;
  });
  for (const shotId of remaining) film.timeline.push({...cutTemplate,shotId});
  return film;
}
export function issues(film,assets) {
  const result=[];
  for (const s of shots(film)) {
    const warn=message=>result.push({id:s.id,message});
    if (!s.imagePrompt.trim() || !s.videoPrompt.trim()) warn('ยังขาด Prompt ภาพหรือวิดีโอ');
    if (outdated(assets,s.id)) warn('วิดีโอใช้ภาพต้นฉบับเวอร์ชันเก่า');
    for (const c of film.costumes) if (s.costumes.includes(c.id) && c.character && !s.characters.includes(c.character)) warn('ตรวจตัวละครเจ้าของชุด '+c.name);
    for (const l of s.lines) {
      if (!s.characters.includes(l.character)) warn('ผู้พูดอยู่นอกรายชื่อตัวละคร '+l.id);
      if (l.end>s.seconds) warn('บทพูดยาวเกินช็อต '+l.id);
      const v=selected(assets,'voice-'+l.id);
      if (v?.seconds>l.end-l.start+0.05) warn('ช่วงเวลาสั้นกว่าไฟล์เสียง '+l.id);
      if (v && (v.text!==l.text || v.voiceId!==film.characters.find(c=>c.id===l.character)?.voiceId)) warn('ตรวจเสียงหลังเปลี่ยนบทหรือ Voice ID '+l.id);
    }
  }
  return result;
}
