// The private proxy and volunteer pool accept exactly the same mask contract.
// Pixel validation happens in Bridge before it admits the job to the GPU queue.
export const duoModes=['auto','chat','prompt','expand','direct','focus','inpaint'];
export const needsFocus=mode=>mode==='focus' || mode==='inpaint';

export function validFocusInput(body,reference) {
  const {mode,mask,fictionalAdultOnly}=body;
  if(needsFocus(mode) && (!reference || body.maliTurn!==true)) return false;
  if(mode==='inpaint') return fictionalAdultOnly===true && typeof mask==='string' &&
    mask.length<=1400000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(mask);
  return mask===undefined && fictionalAdultOnly===undefined && (mode!=='focus' || body.review===false);
}
