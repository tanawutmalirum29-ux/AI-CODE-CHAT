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
  // An open Android tab continues to send the last model ID until /api/models
  // refreshes the provider. Never substitute a standard model for Uncensored.
  const current = catalog[0]?.id;
  if (catalog.length === 1 && current === uncensored.id && model === standardId) model = current;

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
