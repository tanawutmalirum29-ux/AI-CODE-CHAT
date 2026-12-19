import {gameEngine} from './game-story.mjs';

// Render with DOM text nodes only. The exported player runs with no network,
// framework, eval, credentials or access to the editor's API.
export function player(root,story,resolve,debug=false,start) {
  let engine=gameEngine(story), state=engine.enter(start), route=[state.shot.id], before=state.before;
  const el=(tag,parent,text,cls)=>{
    const node=document.createElement(tag);
    if (text!=null) node.textContent=text;
    if (cls) node.className=cls;
    parent.append(node);return node;
  };
  let mediaKey,timer;
  const fingerprint=shot=>JSON.stringify(shot.assets.map(id=>{
    const v=resolve(id,shot.versions?.[id]);
    return [id,v?.version,v?.path,v?.status];
  }));
  function render() {
    clearTimeout(timer);
    root.replaceChildren();
    const stage=el('section',root,null,'vn-stage');
    const shot=state.shot, loaded=[];
    let inspector;
    const inspect=()=>{
      if (inspector) inspector.textContent=JSON.stringify({route,before,entry:state.before,entryReasons:state.entryReasons,
        after:state.vars,conditions:state.choices,media:loaded},null,2);
    };
    const status=el('div',stage,null,'vn-status');
    if (['Animation','Transition'].includes(shot.type)) {
      stage.classList.add('vn-fade');
      if (Number(shot.seconds)>0) stage.style.animationDuration=Number(shot.seconds)+'s';
    }
    for (const id of shot.assets) {
      const info=resolve(id,shot.versions?.[id]);
      if (!info?.path) {
        const why=info?.status||'รอสื่อ';
        loaded.push({id,status:why});el('span',status,id+' · '+why);continue;
      }
      const tag=info.mime.startsWith('video/')?'video':info.mime.startsWith('audio/')?'audio':'img';
      const media=el(tag,stage,null,'vn-'+(info.role==='character'?'character':'background'));
      if (tag!=='img') {
        media.controls=true;media.autoplay=true;media.playsInline=true;
        media.muted=tag==='video'; media.loop=info.kind==='music';
        if (tag==='video') {
          const toggle=el('button',status,'เล่นวิดีโอ'),sound=el('button',status,'เปิดเสียง');
          toggle.onclick=()=>media.paused?media.play().catch(()=>{toggle.textContent='เล่นไม่ได้';}):media.pause();
          media.onplaying=()=>{toggle.textContent='พักวิดีโอ';};
          media.onpause=()=>{toggle.textContent='เล่นวิดีโอ';};
          sound.onclick=()=>{media.muted=!media.muted;sound.textContent=media.muted?'เปิดเสียง':'ปิดเสียง';};
        }
      }
      const item={id,version:info.version,path:info.path,status:'loading'};
      loaded.push(item);
      media.addEventListener(tag==='img'?'load':'loadeddata',()=>{item.status='loaded';inspect();});
      media.onerror=()=>{
        item.status='error';inspect();
        el('span',status,'โหลดไม่ได้ · '+id+' v'+info.version);
      };
      media.src=info.path;media.alt=id;
    }
    mediaKey=fingerprint(shot);
    const panel=el('div',stage,null,'vn-panel');
    el('strong',panel,shot.speaker||shot.name);
    el('p',panel,shot.text);
    const actions=el('div',panel,null,'vn-actions');
    for (const c of state.choices) {
      const btn=el('button',actions,c.label);
      btn.disabled=!!c.reasons.length;btn.title=c.reasons.join(', ');
      btn.onclick=()=>{
        before=state.vars;
        state=engine.enter(c.to,c.after);
        route.push(c.to);render();
      };
      if (!btn.disabled && !shot.choices.length && ['Transition','Animation'].includes(shot.type) &&
          Number(shot.seconds)>0 && Number(shot.seconds)<86400) {
        timer=setTimeout(()=>{if (btn.isConnected && root.contains(btn)) btn.click();},Number(shot.seconds)*1000);
      }
    }
    if (!state.choices.length) el('button',actions,'จบ · เล่นอีกครั้ง').onclick=()=>reset();
    if (debug) {inspector=el('pre',root,'','vn-debug');inspect();}
  }
  function reset(id) {
    state=engine.enter(id);before=state.before;route=[state.shot.id];render();
  }
  render();
  return {reset,refresh(nextStory,nextResolve,showDebug=debug){
    const changed=JSON.stringify(nextStory)!==JSON.stringify(story) || showDebug!==debug;
    debug=showDebug;
    story=nextStory;resolve=nextResolve;engine=gameEngine(story);
    if (!engine.shots.some(s=>s.id===state.shot.id)) return reset();
    state=engine.enter(state.shot.id,state.before);
    if (changed || fingerprint(state.shot)!==mediaKey) render();
  }};
}
