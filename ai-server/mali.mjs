// Only the bundled llama.cpp server uses this profile. User-defined upstreams
// have their own model names, system prompts and authentication.
export const standardId = 'Qwen3-4B-Instruct-2507';
export const uncensored = {
  id:standardId+'-Uncensored',
  repo:'hletrd/Qwen3-4B-Instruct-2507-Uncensored-GGUF',
  revision:'c71234df6937efb597c75635eaaf0d5c5efa17e5',
  bytes:2497279584,
  hash:'954dc8a5887c85aa8863a0ab6aa923ebfe13f8288e479612fc46cfd51ea0a477'
};

export function bundledChat({model,messages}, catalog, name) {
  // A stale selection must be refreshed by the user. The gateway checks the ID.
  const current = model;

  const identity = 'คุณเป็นผู้ช่วย AI ชื่อ “'+name+'” ใน AI Code Chat ใช้ชื่อนี้ในการแนะนำตัวและเมื่อผู้ใช้ถามชื่อ '
    + 'แม้ในประวัติแชตก่อนหน้านี้คุณเคยตอบชื่ออื่น หากผู้ใช้ถามแค่ชื่อ ให้ตอบสั้น ๆ เพียงประโยคเดียว ชื่อโมเดลพื้นฐานคือ '+current
    + ' ให้บอกชื่อโมเดลเมื่อผู้ใช้ถามเกี่ยวกับโมเดลเท่านั้น';
  const first = messages[0];
  if (first?.role !== 'system') return {model,messages:[{role:'system',content:identity},...messages]};
  // Qwen's template expects one initial system message. Preserve the site's
  // instructions, including project context and any tool requirements.
  const content = Array.isArray(first.content)
    ? [...first.content,{type:'text',text:'\n\n'+identity}]
    : [first.content,identity].filter(Boolean).join('\n\n');
  return {model,messages:[{...first,content},...messages.slice(1)]};
}

// Read scalar UINT32 metadata from the bounded header of a hash-verified Qwen GGUF.
// The CPU backend shares RAM with the OS and cannot use GPU-only --fit.
export function cpuContext(header, weights, available) {
  const field = key => {
    const label='qwen3.'+key;
    const i=header.indexOf(label), end=i+label.length;
    if (i<8 || end+8>header.length || header.readBigUInt64LE(i-8)!==BigInt(label.length) ||
        header.readUInt32LE(end)!==4) return 0;
    return header.readUInt32LE(end+4);
  };
  const native=field('context_length'), layers=field('block_count'), kvHeads=field('attention.head_count_kv');
  const dim=field('embedding_length')/field('attention.head_count');
  const kvBytes=2*layers*kvHeads*((field('attention.key_length') || dim)+(field('attention.value_length') || dim));
  if (!native || !kvBytes || !Number.isFinite(kvBytes)) return;
  const room=available-weights-Math.max(512*1024**2,available/8);
  const fitted=Math.min(native,Math.floor(room/kvBytes/256)*256);
  return fitted>0 ? fitted : undefined;
}
