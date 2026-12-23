// Labels and capabilities only. The share protocol never accepts a provider URL or an arbitrary model.
export const shareProfiles = new Map([
  ['14', ['Qwen3 14B', 'chat']],
  ['32', ['Qwen3 32B', 'chat']],
  ['vl', ['Qwen3.5 27B', 'chat', 'vision']],
  ['image', ['Qwen Rapid v23', 'image']],
  ['combo', ['Qwen3.5 + Qwen Rapid', 'chat', 'vision', 'image']],
  ['video', ['Wan 2.2 + Qwen Rapid', 'video', 'image']],
  ['sulphur', ['Sulphur 2 + Qwen Rapid', 'video', 'image']],
  ['hyperswap', ['HyperSwap 1a', 'swap']],
  ['qwen4', ['Qwen4 Prompt', 'chat', 'vision']],
  ['coder14', ['Qwen2.5 Coder 14B', 'code']],
  ['coder30', ['Qwen3 Coder 30B', 'code']],
  ['mali4', ['มะลิ 4B', 'chat']],
  ['mali4u', ['มะลิ 4B Uncensored', 'chat']],
  ['mali17', ['มะลิ 1.7B', 'chat']],
  ['mali06', ['มะลิ 0.6B', 'chat']]
]);
export const shareKinds = new Map([
  ['chat','ข้อความ'], ['code','เขียนโค้ด'], ['vision','อ่านภาพ'], ['image','สร้างภาพ'],
  ['video','สร้างวิดีโอ'], ['swap','สลับใบหน้า']
]);
