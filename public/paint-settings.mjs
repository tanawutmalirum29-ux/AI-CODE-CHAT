// One allowlist for the settings page and both authenticated image paths.
export const paintModes = Object.freeze({
  auto: 'Auto · เลือกตาม GPU',
  maximum_speed: 'Maximum Speed · เน้นความเร็ว',
  maximum_quality: 'Maximum Quality · คงคุณภาพ',
  low_vram: 'Low VRAM · ใช้ VRAM น้อย',
  cost_efficient: 'Cost Efficient · เน้นภาพต่อชั่วโมง',
  stability: 'Stability · เน้นเสถียรภาพ',
  custom: 'Custom · กำหนดพื้นที่สำรอง'
});

export function paintSettings(mode, reserve) {
  return {
    performanceMode: typeof mode === 'string' && Object.hasOwn(paintModes, mode) ? mode : 'auto',
    reserveGiB: Math.max(.5, Math.min(16, Number(reserve) || 3))
  };
}

export function paintFields(provider) {
  const {performanceMode, reserveGiB} = paintSettings(provider.performanceMode, provider.reserveGiB);
  if (performanceMode === 'auto') return {};
  return {performance_mode: performanceMode, ...(performanceMode === 'custom' ? {reserve_gib: reserveGiB} : {})};
}
