import { escHtml } from './chat-render-utils.mjs';

/** A chat stores only its exact work target; credentials never enter this object. */
export function normalizeGithubTarget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let repository = String(value.repository || '').trim();
  repository = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git\/?$/i, '').replace(/\/$/, '');
  const branch = String(value.branch || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(repository)) return null;
  if (branch.length > 240 || /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\/\/|\.$|\.lock(?:\/|$)/.test(branch) || branch.startsWith('/') || branch.endsWith('/')) return null;
  return { repository, branch };
}

export function githubTargetKey(value) {
  const target = normalizeGithubTarget(value);
  return target ? `${target.repository.toLowerCase()}@${target.branch}` : '';
}

export function githubCapabilityText(status = {}, target = null) {
  if (!status.connected) return 'เชื่อมบัญชีครั้งเดียว แล้วเลือก Repository และ Branch ให้ AI ทำงาน';
  const lines = [];
  if (target?.repository && target.repository.toLowerCase() === String(status.repository || '').toLowerCase()) {
    const permissions = status.permissions || {};
    lines.push(permissions.admin ? 'บัญชีมีสิทธิ์ Admin' : permissions.push || permissions.maintain ? 'บัญชีมีสิทธิ์อ่านและเขียน' : permissions.pull ? 'บัญชีมีสิทธิ์อ่าน' : 'สิทธิ์ขึ้นอยู่กับ Token และ Repository');
  } else lines.push('ใช้สิทธิ์ของ Token กับ Repository ที่เลือก');
  lines.push('ตรวจผล Build / Test ผ่าน GitHub Actions');
  if (status.capabilities?.runtime === 'cloudflare-worker') lines.push('Cloudflare Worker ใช้ GitHub API; ไม่มี Terminal ในเครื่อง');
  else if (status.capabilities?.localShell) lines.push('Terminal พร้อมสำหรับโปรเจกต์ ZIP');
  return lines.join(' · ');
}

/** Fetch pages from our own API, not the remote Link URL. Deduplicate movement between pages. */
export async function fetchGithubBranches(api, repository, isCurrent = () => true) {
  const branches = new Map();
  let page = 1;
  for (let count = 0; count < 200; count++) {
    const result = await api(`github/branches?repository=${encodeURIComponent(repository)}&page=${page}`);
    if (!isCurrent()) return null;
    for (const branch of result.branches || []) if (branch?.name) branches.set(branch.name, branch);
    if (!result.pagination?.next) return { branches: [...branches.values()], incomplete: false };
    const next = Number(result.pagination.next.page);
    if (!Number.isSafeInteger(next) || next <= page) break;
    page = next;
  }
  return { branches: [...branches.values()], incomplete: true };
}

export function createGithubWorkspace({ api, mount, targetMount, zipSection, getZipLabel = () => '', getGameLabel = () => '', beforeChange = async () => {}, onChange = () => {}, reveal = () => {}, initialSource = 'zip' }) {
  let status = { connected: false }, source = initialSource === 'github' ? 'github' : 'zip';
  let activeTarget = null, busy = false, loading = true, agentEnabled = true, restored = false, repoPage = 0;
  let repositories = [], branchRequest = 0;
  mount.innerHTML = `<div class="workspace-source" role="group" aria-label="แหล่งโปรเจกต์"><button type="button" data-source="github">GitHub</button><button type="button" data-source="zip">ZIP Workspace</button></div>
    <details class="sec github-panel" open><summary><span class="sec-ic">⌘</span><span class="sec-t">GitHub</span><span class="sec-s" data-account>ยังไม่เชื่อมต่อ</span></summary><div class="sec-body">
    <div class="github-connection" data-connection></div>
    <form class="github-form" autocomplete="off">
      <label>Repository<input data-repository type="text" placeholder="owner/repo หรือ GitHub URL" autocapitalize="off" spellcheck="false" autocomplete="off" required></label>
      <div class="github-picker-actions"><button type="button" class="g" data-repositories>ดู Repository ของฉัน</button><button type="button" class="g" data-more hidden>โหลดเพิ่ม</button></div>
      <select data-picker aria-label="เลือก Repository จากบัญชี" hidden><option value="">เลือก Repository…</option></select>
      <label>Branch<div class="github-branch-row"><input data-branch type="text" placeholder="ใช้ Default branch" list="githubBranchOptions" autocapitalize="off" spellcheck="false" autocomplete="off"><button type="button" class="g" data-branches aria-label="โหลดรายการ Branch" title="โหลดรายการ Branch">↻</button></div></label>
      <datalist id="githubBranchOptions"></datalist>
      <details class="github-credentials"><summary>การเชื่อมต่อบัญชี</summary><label>GitHub access token<input data-token type="password" placeholder="วาง Token ของบัญชี GitHub" autocomplete="off" spellcheck="false" autocapitalize="off"></label><small>Token เก็บฝั่งเซิร์ฟเวอร์ ไม่ส่งเข้าแชทหรือโมเดล</small><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">สร้าง Token บน GitHub ↗</a><small>เลือก Repository ที่ต้องการ และสิทธิ์ Contents / Pull requests / Issues / Actions ตามงานที่ใช้</small></details>
      <button type="submit" data-connect>เชื่อมต่อและเลือกโปรเจกต์</button>
    </form>
    <p class="github-capabilities" data-capabilities></p><p class="github-message" data-message role="status" aria-live="polite"></p>
    <button type="button" class="g github-disconnect" data-disconnect hidden>ยกเลิกการเชื่อมต่อ</button>
    </div></details>`;
  targetMount.innerHTML = '<button type="button" class="workspace-target" aria-label="เลือกโปรเจกต์ที่ AI จะทำงาน"><span class="workspace-target-dot" aria-hidden="true"></span><span data-target-label></span><span class="workspace-target-source"></span><span aria-hidden="true">⌄</span></button>';
  const $ = selector => mount.querySelector(selector);
  const repositoryField = $('[data-repository]'), branchField = $('[data-branch]'), tokenField = $('[data-token]');
  const targetButton = targetMount.querySelector('button');
  const message = (value = '', error = false) => { $('[data-message]').textContent = value; $('[data-message]').classList.toggle('error', error); };
  const notify = () => onChange({ source, github: source === 'github' ? activeTarget : null });
  const render = () => {
    mount.dataset.source = source;
    document.body.dataset.codeSource = source;
    $('.github-panel').hidden = source !== 'github';
    zipSection.hidden = source === 'github';
    for (const button of mount.querySelectorAll('[data-source]')) button.setAttribute('aria-pressed', String(button.dataset.source === source));
    $('[data-account]').textContent = status.connected ? status.login || 'เชื่อมต่อแล้ว' : 'ยังไม่เชื่อมต่อ';
    $('[data-connection]').textContent = status.connected ? `✓ ${status.login ? `เชื่อมต่อ ${status.login}` : 'เชื่อมต่อ GitHub แล้ว'}` : 'ให้ AI อ่านโค้ด แก้ไฟล์ และจัดการงานบน GitHub';
    $('[data-connection]').classList.toggle('connected', !!status.connected);
    $('[data-connect]').textContent = loading ? 'กำลังตรวจสอบ…' : status.connected ? 'ใช้ Repository / Branch นี้' : 'เชื่อมต่อและเลือกโปรเจกต์';
    $('[data-disconnect]').hidden = !status.connected;
    $('[data-capabilities]').textContent = githubCapabilityText(status, activeTarget);
    for (const element of mount.querySelectorAll('button, input, select')) element.disabled = busy || loading;
    $('[data-repositories]').disabled ||= !status.connected;
    $('[data-branches]').disabled ||= !status.connected;
    $('[data-more]').disabled ||= !status.connected;
    targetButton.disabled = busy || loading;
    const label = source === 'github' ? activeTarget ? `${activeTarget.repository} · ${activeTarget.branch || 'Default branch'}` : 'เลือก Repository บน GitHub' : getGameLabel() || getZipLabel() || 'เลือกโปรเจกต์ ZIP';
    targetMount.querySelector('[data-target-label]').textContent = label;
    targetMount.querySelector('.workspace-target-source').textContent = agentEnabled ? source === 'github' ? 'GitHub Agent' : getGameLabel() ? 'Game Studio' : 'ZIP Agent' : 'แชท';
    targetButton.dataset.ready = String(source === 'github' ? !!status.connected && !!activeTarget : !!getZipLabel());
    targetButton.title = agentEnabled ? `โปรเจกต์ที่จะทำงาน: ${label}` : 'โหมดแชท · เปิด AI Agent เพื่อใช้เครื่องมือกับโปรเจกต์นี้';
  };
  const setFields = target => { repositoryField.value = target?.repository || ''; branchField.value = target?.branch || ''; };
  const changeSource = async next => {
    if (busy || loading || next === source) return;
    await beforeChange(); source = next;
    if (source === 'github' && !activeTarget) { activeTarget = normalizeGithubTarget(status); setFields(activeTarget); }
    render(); notify();
  };
  const loadBranches = async () => {
    const input = normalizeGithubTarget({ repository: repositoryField.value });
    if (!input) throw new Error('กรอก Repository เป็น owner/repo หรือ GitHub URL ก่อน');
    const sequence = ++branchRequest;
    const current = () => sequence === branchRequest && normalizeGithubTarget({ repository: repositoryField.value })?.repository === input.repository;
    const result = await fetchGithubBranches(api, input.repository, current);
    if (!result || !current()) return;
    $('#githubBranchOptions').innerHTML = (result.branches || []).map(branch => `<option value="${escHtml(branch.name)}">${branch.protected ? 'Protected branch' : ''}</option>`).join('');
    message(`พบ ${result.branches?.length || 0} Branch${result.incomplete ? ' · ยังโหลดไม่ครบ สามารถพิมพ์ชื่อ Branch อื่นได้' : ''}`);
  };
  const loadRepositories = async append => {
    const page = append ? repoPage + 1 : 1;
    const result = await api(`github/repositories?page=${page}`);
    repositories = append ? [...repositories, ...(result.repositories || [])] : result.repositories || [];
    repoPage = page;
    const picker = $('[data-picker]');
    picker.innerHTML = '<option value="">เลือก Repository…</option>' + repositories.map(repo => `<option value="${escHtml(repo.full_name)}">${escHtml(repo.full_name)}${repo.private ? ' · Private' : ''}</option>`).join('');
    picker.hidden = false;
    $('[data-more]').hidden = !result.pagination?.next && (result.repositories?.length || 0) < 100;
    message(`พบ ${repositories.length} Repository · พิมพ์ลิงก์โดยตรงได้เช่นกัน`);
  };
  const perform = async operation => {
    if (busy || loading) return;
    loading = true; message(); render();
    try { await operation(); } catch (error) { message(error.message || 'เชื่อมต่อ GitHub ไม่สำเร็จ', true); }
    finally { loading = false; tokenField.value = ''; render(); }
  };
  for (const button of mount.querySelectorAll('[data-source]')) button.onclick = () => changeSource(button.dataset.source).catch(error => message(error.message, true));
  targetButton.onclick = () => { reveal(); if (source === 'github') { $('.github-panel').open = true; repositoryField.focus(); } else { zipSection.open = true; zipSection.querySelector('select')?.focus(); } };
  $('[data-repositories]').onclick = () => perform(() => loadRepositories(false));
  $('[data-more]').onclick = () => perform(() => loadRepositories(true));
  $('[data-branches]').onclick = () => perform(loadBranches);
  $('[data-picker]').onchange = async event => {
    if (!event.target.value) return;
    const repo = repositories.find(item => item.full_name === event.target.value);
    repositoryField.value = event.target.value;
    branchField.value = repo?.default_branch || '';
    await perform(loadBranches);
  };
  repositoryField.addEventListener('input', () => {
    if (normalizeGithubTarget({ repository: repositoryField.value })?.repository !== activeTarget?.repository) { branchField.value = ''; $('#githubBranchOptions').innerHTML = ''; branchRequest++; }
  });
  $('.github-form').onsubmit = async event => {
    event.preventDefault();
    const target = normalizeGithubTarget({ repository: repositoryField.value, branch: branchField.value });
    if (!target) { tokenField.value = ''; return message('Repository หรือ Branch ไม่ถูกต้อง ใช้ owner/repo หรือ https://github.com/owner/repo', true); }
    const token = tokenField.value.trim(); tokenField.value = '';
    await perform(async () => {
      const result = !status.connected || token
        ? await api('github/connect', { method: 'POST', body: JSON.stringify({ ...target, ...(token ? { token } : {}) }) })
        : await api('github/repository', { method: 'PATCH', body: JSON.stringify(target) });
      const verifiedTarget = normalizeGithubTarget(result);
      if (!verifiedTarget) throw new Error('GitHub ยังไม่ยืนยัน Repository ที่เลือก');
      if (githubTargetKey(verifiedTarget) !== githubTargetKey(activeTarget) || source !== 'github') await beforeChange();
      status = result; activeTarget = verifiedTarget; source = 'github'; setFields(activeTarget);
      $('.github-credentials').open = false; message('พร้อมทำงาน · ส่งคำสั่งในแชทได้เลย'); notify();
    });
  };
  $('[data-disconnect]').onclick = () => perform(async () => {
    status = await api('github', { method: 'DELETE' });
    tokenField.value = ''; $('.github-credentials').open = true;
    message('ยกเลิกการเชื่อมต่อแล้ว · เชื่อมต่อใหม่เพื่อทำงานต่อ'); notify();
  });
  render();
  return {
    async init() {
      try {
        status = await api('github');
        if (!restored) { activeTarget = normalizeGithubTarget(status); setFields(activeTarget); }
        $('.github-credentials').open = !status.connected;
      } catch (error) { message(error.message || 'โหลดการเชื่อมต่อ GitHub ไม่สำเร็จ', true); }
      finally { loading = false; render(); }
    },
    get source() { return source; },
    get connected() { return !!status.connected; },
    get target() { return source === 'github' && activeTarget ? { ...activeTarget } : null; },
    get pending() { return loading; },
    snapshot() { return source === 'github' && activeTarget ? { ...activeTarget } : null; },
    restore(target) { restored = true; activeTarget = normalizeGithubTarget(target); source = target ? 'github' : 'zip'; setFields(activeTarget); render(); },
    async ensureTarget(target) {
      if (busy || loading) throw new Error('กำลังตรวจสอบโปรเจกต์ กรุณารอสักครู่');
      if (!status.connected) throw new Error('เชื่อมต่อบัญชี GitHub ก่อนทำงานต่อ');
      const expected = normalizeGithubTarget(target);
      if (!expected?.branch) throw new Error('งานเดิมไม่มีข้อมูล Branch ที่ยืนยันได้ กรุณาเลือก Branch เดิมก่อน');
      loading = true; render();
      try {
        const result = await api('github/repository', { method: 'PATCH', body: JSON.stringify(expected) });
        if (githubTargetKey(result) !== githubTargetKey(expected)) throw new Error('Repository หรือ Branch ไม่ตรงกับงานเดิม จึงยังไม่เริ่มทำต่อ');
        status = result; activeTarget = expected; source = 'github'; setFields(activeTarget);
        return { ...activeTarget };
      } finally { loading = false; render(); }
    },
    setBusy(value) { busy = !!value; render(); },
    setMode(value) { agentEnabled = value !== 'off'; render(); },
    refreshBadge: render,
    useZip() { return changeSource('zip'); },
    async openGithub() { await changeSource('github'); reveal(); $('.github-panel').open = true; repositoryField.focus(); }
  };
}
