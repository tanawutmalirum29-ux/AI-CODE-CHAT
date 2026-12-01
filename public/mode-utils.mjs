export function normalizeAgentMode(value, fallback = 'local') {
  if (value === 'local' || value === 'off') return value;
  return fallback === 'off' ? 'off' : 'local';
}

export function getAgentModeUi(value) {
  const enabled = normalizeAgentMode(value) === 'local';
  return enabled
    ? {
        enabled: true,
        name: 'AI Agent',
        description: 'เปิด · แก้ไขโปรเจกต์',
        ariaLabel: 'โหมด AI Agent เปิดอยู่ กดเพื่อปิดและเปลี่ยนเป็นแชทธรรมดา',
        title: 'AI Agent เปิดอยู่: AI อ่านและแก้ไขไฟล์ในโปรเจกต์ที่เลือกได้'
      }
    : {
        enabled: false,
        name: 'แชทธรรมดา',
        description: 'ปิด · ไม่แก้ไฟล์',
        ariaLabel: 'โหมดแชทธรรมดาเปิดอยู่ กดเพื่อเปิด AI Agent',
        title: 'แชทธรรมดา: AI สนทนาและให้คำแนะนำ แต่ไม่ใช้เครื่องมือแก้ไขโปรเจกต์'
      };
}
