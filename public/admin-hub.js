// Private workspace switcher. Only named, same-origin destinations are offered.
(() => {
  if (!document.documentElement.classList.contains('console')) return;
  const actions = [
    ['grid', 'ภาพรวม', '/admin#overview', 'ศูนย์ควบคุม dashboard'],
    ['image', 'Studio ภาพและวิดีโอ', '/admin/studio', 'สร้างภาพ สลับหน้า FaceSwap Image Vault คลัง'],
    ['layers','Game Studio','/admin/game','เกม เนื้อเรื่อง visual novel'],
    ['book', 'Manga Studio', '/admin/manga', 'มังงะ ตัวละคร ฉาก'],
    ['spark','นักพัฒนา AI','/admin/developer','agent worker github runpod PR'],
    ['code', 'AI Code Chat', '/admin/coding', 'แชท โค้ด github zip'],
    ['key','API และโมเดล','/admin/coding#providers','คีย์ เชื่อมต่อ'],
    ['image','Studio ในแชท','/admin/coding#studio','สร้างภาพ'],
    ['link', 'การเชื่อมต่อ', '/admin#providers', 'ผู้ให้บริการ provider API'],
    ['gpu', 'ตั้งค่า GPU', '/admin/coding#gpu', 'runpod endpoint'],
    ['globe', 'โมเดลสาธารณะ', '/admin#public', 'ผู้ใช้ทั่วไป'],
    ['shield', 'ความปลอดภัยของสื่อ', '/admin#safety', 'ตัวตรวจ scanner moderation'],
    ['users', 'รหัสเชิญและสิทธิ์', '/admin#invites', 'เครดิต invite'],
    ['plus', 'สร้างรหัสเชิญ', '/admin#invite-new', 'ออกสิทธิ์'],
    ['pulse', 'สถานะระบบ', '/admin#system', 'เซิร์ฟเวอร์ ฐานข้อมูล']
  ];
  const icon = name => '<svg class="icon" aria-hidden="true"><use href="/icons.svg#'+name+'"></use></svg>';
  function openHub() {
    if (window.AdminLock?.leaving || !document.getElementById('adminQuickLock') || document.querySelector('dialog[open],.uik-overlay,#studio.on,#cfg.on,#dlg.on,.prompt-library-modal:not([hidden])')) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'admin-hub';
    dialog.setAttribute('aria-label','ค้นหาเมนู');
    dialog.innerHTML = '<div>'+icon('search')+'<input type="search" aria-label="ค้นหาเมนู" autocomplete="off" placeholder="ค้นหาเมนูหรือเครื่องมือ" autofocus><button type="button" aria-label="ปิดการค้นหา">'+icon('close')+'</button></div><nav aria-label="เมนูที่พบ"></nav>';
    const nav = dialog.querySelector('nav'), input = dialog.querySelector('input');
    let current = 0;
    const highlight = index => {
      const links = nav.querySelectorAll('a');
      if (!links.length) return;
      current = (index+links.length)%links.length;
      links.forEach((a,i)=>a.classList.toggle('chosen',i===current));
      links[current].scrollIntoView({block:'nearest'});
    };
    function filter() {
      const term=input.value.trim().toLowerCase();
      nav.replaceChildren();
      for (const [symbol,label,url,keywords] of actions) {
        if (!(label+' '+keywords).toLowerCase().includes(term)) continue;
        const a = document.createElement('a');
        a.href=url;
        a.innerHTML=icon(symbol)+'<span>'+label+'</span>'+icon('arrow-right');
        a.onclick=()=>dialog.close();
        nav.append(a);
      }
      if (!nav.children.length) nav.textContent='ไม่พบเมนูที่ค้นหา';
      highlight(0);
    }
    input.oninput=filter;
    input.onkeydown=e=>{
      if (e.key==='Escape') { e.preventDefault(); dialog.close(); return; }
      if (e.key==='Enter') nav.children[current]?.click();
      if (['ArrowUp','ArrowDown'].includes(e.key)) {
        e.preventDefault(); highlight(current+(e.key==='ArrowDown'?1:-1));
      }
    };
    dialog.querySelector('button').onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>dialog.remove(),{once:true});
    document.body.append(dialog);
    dialog.showModal();
    filter();
  }
  document.addEventListener('click',event=>{if(event.target.closest('[data-jump]'))openHub();});
  document.addEventListener('keydown',event=>{
    if ((event.ctrlKey||event.metaKey) && event.key.toLowerCase()==='k' && document.getElementById('adminQuickLock')) {
      event.preventDefault(); openHub();
    }
  });
})();
