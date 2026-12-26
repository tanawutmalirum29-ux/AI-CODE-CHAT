// Loaded before the page's admin boot code. Public Studio never calls enable().
(() => {
  const marker = 'studio.admin.locked';
  const position = 'studio.admin.lockPosition';
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  const locked = () => {
    if (read(marker)==='1') return true;
    try { return /(?:^|;\s*)admin_locked=1(?:;|$)/.test(document.cookie); } catch { return false; }
  };
  let button, leaving = false, channel;
  try { channel = new BroadcastChannel(marker); } catch {}

  // Restore before the first paint, only on private routes. The public Studio
  // shares this script, but must never inherit an admin's display preferences.
  const privatePage = /^\/(?:admin(?:\/|$)|(?:admin|index|manga|game|movie|developer)\.html$)/.test(location.pathname);
  const dimKey = 'studio.admin.extraDim';
  const theme = document.querySelector('meta[name="theme-color"]');
  const normalColor = theme?.content;
  let dimmed = false, brightness = 25, controls;

  function applyDim() {
    const root = document.documentElement;
    root.toggleAttribute('data-extra-dim', dimmed);
    root.style.setProperty('--screen-light', String(brightness / 100));
    if (theme) theme.content = dimmed ? '#000000' : normalColor;
    controls?.update();
  }
  function restoreDim() {
    let pref;
    try { pref = JSON.parse(read(dimKey)); } catch {}
    dimmed = pref?.enabled === true;
    brightness = Number.isInteger(pref?.level) && pref.level >= 5 && pref.level <= 60 ? pref.level : 25;
    applyDim();
  }
  function setDim(enabled, level = brightness) {
    dimmed = enabled;
    brightness = level;
    applyDim();
    write(dimKey, JSON.stringify({ enabled, level }));
  }
  if (privatePage) {
    restoreDim();
    window.addEventListener('storage', e => {
      if (!leaving && (e.key === dimKey || e.key === null)) restoreDim();
    });
    // Let someone who left a very low setting restore it before signing in.
    document.addEventListener('DOMContentLoaded', () => {
      if (!leaving && !controls) controls = dimControls();
    }, { once:true });
  }

  function dimControls() {
    const dock = document.createElement('div');
    dock.id = 'extraDim';
    dock.innerHTML = `
      <button type="button" id="extraDimToggle" aria-label="โหมดมืดพิเศษ" title="โหมดมืดพิเศษ" aria-controls="extraDimPanel" aria-expanded="false">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 14.1A9 9 0 0 1 9.9 3.4a7.2 7.2 0 0 0 10.7 10.7Z"/><path d="M17 3v5m-2.5-2.5h5"/></svg>
      </button>
      <div id="extraDimPanel" role="group" aria-label="โหมดมืดพิเศษ" hidden>
        <label for="extraDimLevel">ความสว่างในเว็บ <output for="extraDimLevel"></output></label>
        <input type="range" id="extraDimLevel" min="5" max="60" step="5">
        <div><button type="button" id="extraDimOff">ปิดโหมดมืด</button><button type="button" id="extraDimDone">เสร็จ</button></div>
      </div>`;
    const toggle = dock.querySelector('#extraDimToggle'), panel = dock.querySelector('#extraDimPanel');
    const slider = dock.querySelector('input'), value = dock.querySelector('output');
    function close(focus = false) {
      panel.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      if (focus && !dock.hidden) toggle.focus({preventScroll:true});
    }
    function update() {
      dock.hidden = !button && !dimmed;
      toggle.setAttribute('aria-pressed', String(dimmed));
      slider.value = String(brightness);
      slider.setAttribute('aria-valuetext', brightness + '%');
      value.value = brightness + '%';
      if (!dimmed) close();
    }
    function layout() {
      if (panel.hidden) return;
      const box = toggle.getBoundingClientRect(), view = window.visualViewport;
      const left = view?.offsetLeft || 0, top = view?.offsetTop || 0;
      const width = view?.width || innerWidth, height = view?.height || innerHeight;
      const w = panel.offsetWidth, h = panel.offsetHeight;
      // Keep the lock reachable on either edge, even after rotation.
      const fitLeft = box.left - left >= w + 16;
      const fitRight = left + width - box.right >= w + 16;
      const x = fitLeft ? box.left - w - 8 : box.right + 8;
      let y = box.top - 12;
      if (!fitLeft && !fitRight) {
        const lockBox = button?.getBoundingClientRect() || box;
        const above = Math.min(box.top,lockBox.top), below = Math.max(box.bottom,lockBox.bottom);
        y = above - top > top + height - below ? above - h - 8 : below + 8;
      }
      panel.style.left = Math.max(left + 8, Math.min(x, left + width - w - 8)) + 'px';
      panel.style.top = Math.max(top + 8, Math.min(y, top + height - h - 8)) + 'px';
    }
    toggle.onclick = () => {
      if (!panel.hidden) return close();
      if (!dimmed) setDim(true);
      toggle.setAttribute('aria-expanded', 'true');
      panel.hidden = false;
      layout();
      slider.focus({preventScroll:true});
    };
    slider.oninput = () => setDim(true, slider.valueAsNumber);
    slider.onkeydown = e => e.stopPropagation();
    dock.querySelector('#extraDimOff').onclick = () => { setDim(false); close(true); };
    dock.querySelector('#extraDimDone').onclick = () => close(true);
    dock.addEventListener('click', e => e.stopPropagation());
    document.addEventListener('pointerdown', e => { if (!panel.hidden && !dock.contains(e.target)) close(); }, true);
    window.addEventListener('keydown', e => {
      if (!panel.hidden && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    }, true);
    window.addEventListener('resize', layout);
    document.body.append(dock);
    update();
    return {update, mount(host) {
      if (dock.parentNode !== host) { close(); host.append(dock); }
      update();
    }, place(x,y,top,docked=false) {
      dock.style.left = (docked ? x - 52 : x + 2) + 'px';
      dock.style.top = (docked ? y + 2 : y - top >= 52 ? y - 52 : y + 56) + 'px';
      layout();
    }};
  }

  function curtain() {
    // Hide native dialogs, full-screen previews and the page before any network work.
    document.documentElement.style.setProperty('display', 'none', 'important');
    document.title = 'เข้าสู่ระบบแอดมิน';
    for (const player of document.querySelectorAll('video,audio')) player.pause();
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }
  // Build this page entirely from the already loaded script. A network
  // navigation could hang, fail, or leave the old workspace in the DOM.
  function showLocalLock() {
    try { history.replaceState(null, '', '/admin?locked=1'); } catch {}
    window.stop();
    document.open();
    document.close();
    document.documentElement.lang='th';
    document.title='เข้าสู่ระบบแอดมิน';
    const viewport=document.createElement('meta');
    viewport.name='viewport';
    viewport.content='width=device-width,initial-scale=1,viewport-fit=cover';
    const style=document.createElement('style');
    style.textContent=`
      :root {color-scheme:dark;background:#141514;color:#f4f5f0;font:16px/1.6 system-ui}
      body {margin:0;display:grid;place-items:center;min-height:100vh;min-height:100dvh}
      main {box-sizing:border-box;width:min(92vw,400px);padding:32px;background:#1d1f1c;
        border:1px solid #383c35;border-radius:22px;text-align:center}
      svg {color:#c5f36c;background:#303b25;padding:16px;border-radius:50%}
      h1 {font-size:24px;margin:14px 0 6px} p {color:#c1c4b9;margin:0 0 24px}
      button {background:#c5f36c;color:#202818;border:0;border-radius:12px;min-height:48px;
        padding:10px 20px;width:100%;font:inherit;font-weight:600;cursor:pointer}
      button:disabled {opacity:.65;cursor:wait}`;
    if (dimmed) style.textContent += `
      :root {background:black} main {filter:brightness(${Math.max(.35, brightness/100)})}`;
    document.head.append(viewport,style);
    const main=document.createElement('main');
    main.id='adminLocalLock';
    if (button) main.append(button.querySelector('svg').cloneNode(true));
    const heading=document.createElement('h1'), status=document.createElement('p'), retry=document.createElement('button');
    heading.textContent='เข้าสู่ระบบแอดมิน';
    status.setAttribute('role','status');
    retry.type='button';
    retry.textContent='ลองเชื่อมต่ออีกครั้ง';
    main.append(heading,status,retry);
    document.body.replaceChildren(main);
    return {status,retry};
  }

  function lock(notify = true) {
    if (leaving) return;
    leaving = true;
    curtain();
    if (notify) {
      // The cookie only denies access. The server still requires fresh authentication.
      try {
        document.cookie = 'admin_locked=1; Path=/; Max-Age=86400; SameSite=Strict' +
          (location.protocol === 'https:' ? '; Secure' : '');
      } catch {}
      write(marker, '1');
      try { channel?.postMessage('lock'); } catch {}
    }
    const {status,retry}=showLocalLock();
    let timer, delay=2500;
    const offline='ล็อกเครื่องนี้แล้ว เชื่อมต่ออินเทอร์เน็ตเพื่อเข้าสู่ระบบอีกครั้ง';
    async function reconnect() {
      if (retry.disabled) return;
      clearTimeout(timer);
      if (!navigator.onLine) { status.textContent=offline; return; }
      retry.disabled=true;
      status.textContent='ล็อกเครื่องนี้แล้ว กำลังเชื่อมต่อเพื่อเข้าสู่ระบบอีกครั้ง…';
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),6000);
      const options={cache:'no-store',redirect:'error',signal:controller.signal};
      try {
        // Only the initiator logs out. Other tabs verify the deny cookie via /me.
        // Never sign out a fresh session established from another tab while offline.
        if (notify && locked()) {
          await fetch('/api/auth/logout',{...options,method:'POST',keepalive:true}).catch(()=>{});
        }
        const res=await fetch('/api/me',options);
        if (!res.ok || ((await res.json()).loggedIn!==false && locked())) throw Error();
        location.replace('/admin?locked=1');
      } catch {
        status.textContent=offline;
        retry.disabled=false;
        timer=setTimeout(reconnect,delay);
        delay=Math.min(30000,delay*2);
      } finally { clearTimeout(timeout); }
    }
    retry.onclick=reconnect;
    window.addEventListener('online',reconnect);
    window.addEventListener('pageshow',e=>{if(e.persisted) reconnect();});
    void reconnect();
  }
  const signedIn = () => {
    write(marker, '0');
    if (new URLSearchParams(location.search).has('locked')) history.replaceState(null, '', '/admin');
  };

  function enable() {
    if (locked()) { lock(false); return false; }
    if (button) return true;
    button = document.createElement('button');
    button.type = 'button';
    button.id = 'adminQuickLock';
    button.title = 'ล็อกทันที · ลากเพื่อย้าย';
    button.setAttribute('aria-label', 'ล็อกทันที');
    button.innerHTML = '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v3"/></svg>';
    const style = document.createElement('style');
    style.textContent = `
      #adminQuickLock {all:revert;box-sizing:border-box;position:fixed;inset:auto;z-index:2147483647;
        margin:0;padding:0;display:grid;place-items:center;width:48px;height:48px;
        border:1px solid #ffbcae;border-radius:50%;background:#a32c31;color:white;
        box-shadow:0 3px 15px #0006,0 0 0 3px #ffffff26;cursor:pointer;
        touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;
        --edge-t:env(safe-area-inset-top,0px);--edge-b:env(safe-area-inset-bottom,0px);
        --edge-l:env(safe-area-inset-left,0px);--edge-r:env(safe-area-inset-right,0px)}
      #adminQuickLock:hover {background:#bf3438} #adminQuickLock:focus-visible{outline:3px solid #ffc451;outline-offset:3px}
      #adminQuickLock svg {pointer-events:none}`;
    document.head.append(style);
    if (!controls) controls = dimControls();
    let point;
    try { point = JSON.parse(read(position)); } catch {}
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) point = {x:1,y:0.68};
    const view = window.visualViewport;
    const clamp = n => Math.max(0, Math.min(1,n));
    // Media Studio has its own reserved header slots. The floating controls
    // remain draggable in other workspaces, dialogs, and fullscreen players.
    const inStudioHeader = () => document.documentElement.dataset.viewport === 'studio' &&
      button.parentNode === document.body && !document.fullscreenElement;
    function place(x, y) {
      const css = getComputedStyle(button);
      const gap = side => parseFloat(css.getPropertyValue('--edge-' + side)) || 8;
      const left = (view?.offsetLeft || 0) + Math.max(8,gap('l'));
      const top = (view?.offsetTop || 0) + Math.max(8,gap('t'));
      const w = Math.max(1, (view?.width || innerWidth) - 48 - Math.max(8,gap('r')) - Math.max(8,gap('l')));
      const h = Math.max(1, (view?.height || innerHeight) - 48 - Math.max(8,gap('b')) - Math.max(8,gap('t')));
      const docked = inStudioHeader();
      if (!docked && x !== undefined) point = {x:clamp((x-left)/w),y:clamp((y-top)/h)};
      const bx = Math.round(left + w * (docked ? 1 : clamp(point.x)));
      const by = Math.round(top + (docked ? 0 : h * clamp(point.y)));
      button.style.left = bx + 'px';
      button.style.top = by + 'px';
      button.title = docked ? 'ล็อกทันที' : 'ล็อกทันที · ลากเพื่อย้าย';
      controls.place(bx, by, top, docked);
    }
    // A modal makes elements outside it inert, even with a higher z-index.
    const modals = [];
    function mount() {
      if (leaving) return;
      for (const dialog of document.querySelectorAll('dialog[open]')) if (!modals.includes(dialog)) modals.push(dialog);
      for (let i=modals.length-1;i>=0;i--) if (!modals[i].open || !modals[i].isConnected) modals.splice(i,1);
      const host = document.fullscreenElement || modals.at(-1) || document.body;
      if (button.parentNode !== host) host.append(button);
      controls.mount(host);
      place();
    }
    mount();
    new MutationObserver(mount).observe(document.body, {attributes:true,attributeFilter:['open'],subtree:true});
    document.addEventListener('fullscreenchange', mount);
    window.addEventListener('resize', () => place());
    view?.addEventListener('resize', () => place());
    view?.addEventListener('scroll', () => place());
    let drag, moved = false;
    button.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0) return;
      const rect = button.getBoundingClientRect();
      drag = {id:e.pointerId, x:e.clientX, y:e.clientY, left:rect.left, top:rect.top};
      moved = false;
      button.setPointerCapture(e.pointerId);
    };
    button.onpointermove = e => {
      if (drag?.id !== e.pointerId) return;
      const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
      if (!moved && Math.hypot(dx, dy) < 7) return;
      moved = true;
      place(drag.left+dx, drag.top+dy);
    };
    button.onpointerup = e => {
      if (drag?.id !== e.pointerId) return;
      drag = null;
      if (moved) { if (!inStudioHeader()) write(position, JSON.stringify(point)); }
      else lock();
    };
    button.onpointercancel = button.onlostpointercapture = () => { drag = null; };
    button.onclick = e => { e.stopPropagation(); if (!moved || e.detail === 0) lock(); };
    window.addEventListener('storage', e => { if (e.key === marker && e.newValue === '1') lock(false); });
    channel?.addEventListener('message', e => { if (e.data === 'lock') lock(false); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && locked()) lock(false); });
    window.addEventListener('pagehide', e => { if (e.persisted) curtain(); });
    window.addEventListener('pageshow', e => { if (e.persisted) locked() ? lock(false) : location.reload(); });
    return true;
  }
  window.AdminLock = { enable, signedIn, locked, lock: () => lock(), get leaving() { return leaving; } };
})();
