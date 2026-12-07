/* UI kit: กล่องยืนยันและตัวเลือกแบบ CSS แทนของระบบ (confirm / <select> popup)
   - UIKit.confirm(message, { title, ok, cancel, danger }) → Promise<boolean>
   - <select> ทุกตัวถูกแทนด้วยเมนูแบบ CSS อัตโนมัติ โดย <select> เดิมยังอยู่ใน DOM
     จึงอ่าน .value / ฟัง 'change' / ตั้ง .value ด้วยโค้ดได้เหมือนเดิม */
(() => {
  if (window.UIKit) return;
  const css = `
.uik-overlay{position:fixed;inset:0;z-index:2000;display:grid;place-items:center;padding:18px;background:rgba(5,8,14,.66);backdrop-filter:blur(3px);animation:uik-fade .14s ease}
.uik-dialog{width:min(420px,100%);background:var(--panel,#171e29);color:var(--text,#eef3fa);border:1px solid var(--line,#2a3443);border-radius:18px;padding:20px;box-shadow:0 24px 70px rgba(0,0,0,.5);animation:uik-pop .16s ease}
.uik-title{margin:0 0 8px;font-size:16px;font-weight:800;line-height:1.35}
.uik-message{margin:0;color:var(--muted,#9caabd);font-size:14px;line-height:1.6;white-space:pre-line}
.uik-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:20px;flex-wrap:wrap}
.uik-btn{min-width:88px;padding:10px 16px;border-radius:11px;border:1px solid var(--line,#3a4a64);background:var(--raised,#222e42);color:var(--text,#eef3fa);font:inherit;font-weight:700;cursor:pointer;transition:filter .15s}
.uik-btn:hover{filter:brightness(1.15)}.uik-btn:focus-visible{outline:2px solid var(--blue,var(--accent,#8fb2ff));outline-offset:2px}
.uik-btn.ok{border-color:transparent;background:var(--lime,#b8a4ff);color:var(--on-lime,#101622)}
.uik-btn.danger{border-color:#7a3d4b;background:#4a2330;color:var(--red,#ff929f)}
.uik-select{position:relative;display:block;width:100%;margin-top:6px}
.uik-select>select{position:absolute!important;inset:0;width:100%;height:100%;opacity:0;pointer-events:none;margin:0!important}
.uik-trigger{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:44px;margin:0!important;padding:11px 13px;text-align:left;font:inherit;font-weight:500;color:var(--text,#eef3fa);background:var(--field,#0f1520);border:1px solid var(--line,#3a4658);border-radius:11px;cursor:pointer;transform:none!important}
.uik-trigger:hover:not(:disabled){filter:none;border-color:var(--quiet,#9caabd)}
.uik-trigger:focus-visible,.uik-select.open .uik-trigger{outline:none;border-color:var(--blue,var(--accent,#8fb2ff));box-shadow:0 0 0 2px var(--accent,#8fb2ff)}
.uik-trigger:disabled{opacity:.5;cursor:not-allowed}
.uik-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.uik-caret{flex:none;width:9px;height:9px;border-right:2px solid var(--muted,#9caabd);border-bottom:2px solid var(--muted,#9caabd);transform:rotate(45deg) translateY(-2px);transition:transform .15s}
.uik-select.open .uik-caret{transform:rotate(225deg) translateY(-2px)}
.uik-list{position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:1500;max-height:min(280px,46vh);overflow:auto;margin:0;padding:6px;list-style:none;background:var(--panel2,var(--panel,#1b2434));border:1px solid var(--line,#2a3443);border-radius:13px;box-shadow:0 18px 44px rgba(0,0,0,.45);animation:uik-pop .12s ease}
.uik-select.up .uik-list{top:auto;bottom:calc(100% + 6px)}
.uik-option{padding:10px 11px;border-radius:9px;cursor:pointer;font-size:14px;color:var(--text,#eef3fa);line-height:1.4}
.uik-option[aria-selected=true]{background:var(--tint,#263349);color:var(--accent,#8fb2ff);font-weight:650}
.uik-option.active{background:var(--raised,#33445c);outline:1px solid var(--quiet,#9caabd);outline-offset:-1px}
.uik-option[aria-disabled=true]{opacity:.45;cursor:not-allowed}
@keyframes uik-fade{from{opacity:0}to{opacity:1}}
@keyframes uik-pop{from{opacity:0;transform:translateY(6px) scale(.98)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.uik-overlay,.uik-dialog,.uik-list{animation:none}}
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);

  // ---------- Confirm ----------
  function confirmDialog(message, options = {}) {
    return new Promise(resolve => {
      const previous = document.activeElement;
      const overlay = document.createElement('div'); overlay.className = 'uik-overlay';
      const dialog = document.createElement('div'); dialog.className = 'uik-dialog';
      dialog.setAttribute('role', 'alertdialog'); dialog.setAttribute('aria-modal', 'true');
      const title = document.createElement('h2'); title.className = 'uik-title'; title.textContent = options.title || 'ยืนยันการทำรายการ';
      const body = document.createElement('p'); body.className = 'uik-message'; body.textContent = message;
      const id = 'uik-' + Math.random().toString(36).slice(2, 8);
      title.id = id + '-t'; body.id = id + '-m';
      dialog.setAttribute('aria-labelledby', title.id); dialog.setAttribute('aria-describedby', body.id);
      const actions = document.createElement('div'); actions.className = 'uik-actions';
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'uik-btn'; cancel.textContent = options.cancel || 'ยกเลิก';
      const ok = document.createElement('button'); ok.type = 'button'; ok.className = 'uik-btn ' + (options.danger === false ? 'ok' : 'danger'); ok.textContent = options.ok || 'ยืนยัน';
      actions.append(cancel, ok); dialog.append(title, body, actions); overlay.append(dialog);
      const prevOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
      const done = value => {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove(); document.body.style.overflow = prevOverflow;
        try { previous?.focus?.(); } catch { /* ignore */ }
        resolve(value);
      };
      const onKey = event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); done(false); }
        else if (event.key === 'Tab') {
          const items = [cancel, ok], index = items.indexOf(document.activeElement);
          event.preventDefault(); items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
        }
      };
      cancel.onclick = () => done(false); ok.onclick = () => done(true);
      overlay.addEventListener('mousedown', event => { if (event.target === overlay) done(false); });
      document.addEventListener('keydown', onKey, true);
      document.body.append(overlay);
      (options.danger === false ? ok : cancel).focus(); // ปุ่มอันตรายให้โฟกัสที่ยกเลิกก่อน
    });
  }

  // ---------- Select ----------
  const enhanced = new WeakMap();
  let openInstance = null;
  let selectCount = 0;
  function closeOpen() { if (openInstance) openInstance.close(); }

  function enhance(select) {
    if (enhanced.has(select) || select.multiple || select.size > 1 || select.dataset.native === '1') return;
    const caption = select.labels?.[0]?.cloneNode(true);
    caption?.querySelectorAll('select,input,textarea,button').forEach(child => child.remove());
    const fieldName = caption?.textContent?.trim() || select.title;
    const listId = 'uik-options-' + ++selectCount;
    const wrap = document.createElement('div'); wrap.className = 'uik-select';
    const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'uik-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-controls', listId);
    trigger.setAttribute('aria-haspopup', 'listbox'); trigger.setAttribute('aria-expanded', 'false');
    const label = document.createElement('span'); label.className = 'uik-label';
    const caret = document.createElement('span'); caret.className = 'uik-caret'; caret.setAttribute('aria-hidden', 'true');
    trigger.append(label, caret);
    const list = document.createElement('ul'); list.className = 'uik-list'; list.setAttribute('role', 'listbox'); list.id = listId; list.hidden = true;
    select.parentNode.insertBefore(wrap, select); wrap.append(select, trigger, list);
    select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
    let active = -1;

    const options = () => [...select.options];
    function sync() {
      const chosen = select.options[select.selectedIndex];
      label.textContent = chosen ? chosen.textContent : '';
      trigger.disabled = select.disabled;
      const name = select.getAttribute('aria-label') || fieldName;
      if (name) { trigger.setAttribute('aria-label', name); list.setAttribute('aria-label', name); }
    }
    function build() {
      list.replaceChildren();
      options().forEach((option, index) => {
        const item = document.createElement('li'); item.className = 'uik-option'; item.setAttribute('role', 'option');
        item.textContent = option.textContent; item.dataset.index = String(index); item.id = listId + '-' + index;
        item.setAttribute('aria-selected', String(index === select.selectedIndex));
        if (option.disabled) item.setAttribute('aria-disabled', 'true');
        list.append(item);
      });
    }
    function highlight(index) {
      active = index;
      [...list.children].forEach((item, i) => item.classList.toggle('active', i === index));
      const item = list.children[index];
      if (item) {
        trigger.setAttribute('aria-activedescendant', item.id);
        item.scrollIntoView({ block: 'nearest' });
      }
    }
    function choose(index) {
      const option = select.options[index];
      if (!option || option.disabled) return;
      const changed = select.selectedIndex !== index;
      select.selectedIndex = index; sync(); close(true);
      if (changed) { select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    function open() {
      if (select.disabled || !list.hidden) return;
      closeOpen(); build(); list.hidden = false; wrap.classList.add('open'); trigger.setAttribute('aria-expanded', 'true');
      const room = window.innerHeight - trigger.getBoundingClientRect().bottom;
      wrap.classList.toggle('up', room < 220 && trigger.getBoundingClientRect().top > room);
      highlight(Math.max(0, select.selectedIndex));
      openInstance = { close };
    }
    function close(focus) {
      if (list.hidden) return;
      list.hidden = true; wrap.classList.remove('open'); trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-activedescendant');
      if (openInstance?.close === close) openInstance = null;
      if (focus === true) trigger.focus();
    }
    const step = delta => {
      const all = options(); let i = active;
      for (let n = 0; n < all.length; n++) { i = (i + delta + all.length) % all.length; if (!all[i].disabled) return highlight(i); }
    };
    trigger.addEventListener('click', () => (list.hidden ? open() : close(true)));
    trigger.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (list.hidden) open(); else step(event.key === 'ArrowDown' ? 1 : -1); }
      else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (list.hidden) open(); else choose(active); }
      else if (event.key === 'Escape' && !list.hidden) { event.preventDefault(); event.stopPropagation(); close(true); }
      else if (event.key === 'Tab') close();
      else if (event.key === 'Home' && !list.hidden) { event.preventDefault(); highlight(0); }
      else if (event.key === 'End' && !list.hidden) { event.preventDefault(); highlight(options().length - 1); }
    });
    list.addEventListener('mousedown', event => event.preventDefault()); // ไม่ให้ปุ่มเสียโฟกัสก่อนคลิก
    list.addEventListener('click', event => { const item = event.target.closest('.uik-option'); if (item) choose(Number(item.dataset.index)); });
    list.addEventListener('mousemove', event => { const item = event.target.closest('.uik-option'); if (item) highlight(Number(item.dataset.index)); });
    select.addEventListener('focus', () => trigger.focus());
    select.addEventListener('change', sync);

    // ให้โค้ดที่ตั้ง select.value = ... หรือเปลี่ยน options ยังทำงานและเมนูอัปเดตตาม
    const proto = Object.getPrototypeOf(select);
    for (const prop of ['value', 'selectedIndex']) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop) || Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
      if (desc?.set) Object.defineProperty(select, prop, { configurable: true, get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); sync(); } });
    }
    new MutationObserver(() => { sync(); if (!list.hidden) build(); })
      .observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'selected'] });
    enhanced.set(select, { sync });
    sync();
  }

  function enhanceAll(root = document) { root.querySelectorAll?.('select').forEach(enhance); }
  document.addEventListener('mousedown', event => { if (openInstance && !event.target.closest('.uik-select')) closeOpen(); }, true);
  window.addEventListener('resize', closeOpen);
  window.addEventListener('blur', closeOpen);
  const start = () => {
    enhanceAll();
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'SELECT') enhance(node); else enhanceAll(node);
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.UIKit = { confirm: confirmDialog, enhanceSelects: enhanceAll };
})();
