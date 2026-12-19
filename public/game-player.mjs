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
  let mediaKey;
  function render() {
    root.replaceChildren();
    const stage=el('section',root,null,'vn-stage');
    const shot=state.shot, loaded=[];
    const status=el('div',stage,null,'vn-status');
    for (const id of shot.assets) {
      const info=resolve(id,shot.versions?.[id]);
      if (!info?.path) {el('span',status,id+' · '+(info?.status||'รอสื่อ'));continue;}
      const tag=info.mime.startsWith('video/')?'video':info.mime.startsWith('audio/')?'audio':'img';
      const media=el(tag,stage,null,'vn-'+(info.role==='character'?'character':'background'));
      if (tag!=='img') {
        media.controls=true;media.autoplay=true;media.playsInline=true;
        media.muted=tag==='video'; media.loop=info.kind==='music';
      }
      media.onerror=()=>el('span',status,'โหลดไม่ได้ · '+id+' v'+info.version);
      media.src=info.path;media.alt=id;
      loaded.push([id,info.version,info.path]);
    }
    mediaKey=JSON.stringify(loaded);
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
    }
    if (!state.choices.length) el('button',actions,'จบ · เล่นอีกครั้ง').onclick=()=>reset();
    if (debug) el('pre',root,JSON.stringify({route,before,after:state.vars,conditions:state.choices,media:loaded},null,2),'vn-debug');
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
    const files=state.shot.assets.map(id=>[id,resolve(id,state.shot.versions?.[id])]);
    if (changed || files.some(([,v])=>!v?.path) ||
        JSON.stringify(files.map(([id,v])=>[id,v.version,v.path]))!==mediaKey) render();
  }};
}
