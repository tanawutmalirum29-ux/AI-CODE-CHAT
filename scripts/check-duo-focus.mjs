import assert from 'node:assert/strict';
import {decode,encode} from 'fast-png';

export async function checkDuoFocus(chat,artist,turns,image) {
  // The simulated peer paints every pixel red, even the ones it was told to keep.
  const width=320,height=200,source=new Uint8Array(width*height*4);
  for(let y=0,i=0;y<height;y++) for(let x=0;x<width;x++,i+=4)
    source.set([x%240,y,190,255],i);
  const input=Buffer.from(encode({data:source,width,height,channels:4}));
  const start=turns.length;
  await chat.setViewportSize({width:375,height:812});
  await chat.selectOption('#qModel','paint:duo');
  await chat.selectOption('#paintMode','manual');
  await chat.setInputFiles('#file',{name:'source.png',mimeType:'image/png',buffer:input});
  await chat.locator('#chips img').waitFor();
  await chat.fill('#msg','เปลี่ยนสีหมวก');
  async function begin() {
    await chat.click('#send');
    await chat.click('#dlgOk');
    await chat.locator('#focusDialog[open]').waitFor({timeout:5000});
  }
  await begin();
  assert.ok(await chat.isDisabled('#focusSend'));
  assert.ok(await chat.locator('#focusDialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  const touch=await chat.locator('#focusMask').boundingBox();
  await chat.mouse.move(touch.x+touch.width*.42,touch.y+touch.height*.45);
  await chat.mouse.down();
  await chat.mouse.move(touch.x+touch.width*.68,touch.y+touch.height*.5,{steps:8});
  await chat.mouse.up();
  await chat.check('#focusConsent');
  assert.ok(await chat.isEnabled('#focusSend'));
  await chat.click('#focusUndo');
  assert.ok(await chat.isDisabled('#focusSend'));
  await chat.click('#focusRedo');
  assert.ok(await chat.isEnabled('#focusSend'));
  await chat.click('#focusCancel');
  await chat.locator('#focusDialog[open]').waitFor({state:'detached'});
  assert.equal(turns.length,start);
  assert.equal(await chat.inputValue('#msg'),'เปลี่ยนสีหมวก');
  await chat.setViewportSize({width:1080,height:850});
  await chat.selectOption('#paintMode','focus');
  await begin();
  const request=await artist('poll');
  assert.equal(request.mode,'focus');
  assert.equal(request.review,false);
  assert.equal(request.mask,undefined);
  assert.equal(request.images.length,1);
  const proposal={crop:[200,150,800,850],polygons:[[[350,300],[650,300],[650,700],[350,700]]],prompt:'make the hat red'};
  await artist('result',{id:request.id,output:JSON.stringify({reply:JSON.stringify(proposal)})+'\n'});
  await chat.locator('#focusReset').waitFor({timeout:6000});
  assert.equal(await chat.inputValue('#focusPrompt'),proposal.prompt);
  assert.equal(await chat.isChecked('#focusConsent'),false);
  assert.equal(await chat.isDisabled('#focusSend'),true);
  assert.equal(turns.length,start+1);
  await chat.click('#focusClear');
  await chat.click('#focusReset');
  const box=await chat.locator('#focusMask').boundingBox();
  await chat.click('[data-tool="crop"]');
  await chat.mouse.move(box.x+.8*box.width,box.y+.5*box.height);
  await chat.mouse.down();
  await chat.mouse.move(box.x+.9*box.width,box.y+.5*box.height,{steps:6});
  await chat.mouse.up();
  assert.ok(!(await chat.innerText('#focusSize')).includes('192 × 140'));
  await chat.click('#focusUndo');
  assert.match(await chat.innerText('#focusSize'),/192 × 140/);
  await chat.click('[data-tool="erase"]');
  await chat.mouse.click(box.x+.5*box.width,box.y+.5*box.height);
  await chat.click('[data-tool="paint"]');
  await chat.mouse.click(box.x+.28*box.width,box.y+.5*box.height);
  await chat.fill('#focusPrompt','red hat');
  await chat.check('#focusConsent');
  await chat.click('#focusSend');
  await chat.locator('#focusDialog[open]').waitFor({state:'detached',timeout:5000});
  const task=await artist('poll');
  assert.equal(task.mode,'inpaint');
  assert.equal(task.prompt,'red hat');
  assert.equal(task.fictionalAdultOnly,true);
  assert.equal(task.images.length,1);
  const mask=decode(Buffer.from(task.mask.split(',')[1],'base64'));
  assert.deepEqual([mask.width,mask.height],[192,140]);
  const allowed=(x,y)=>x>=64 && y>=30 && x<256 && y<170 && !!mask.data[((y-30)*192+x-64)*mask.channels];
  assert.ok(allowed(90,100) && !allowed(160,100) && allowed(127,100));
  await chat.locator('.paint-card').last().locator('[role=status]').waitFor({timeout:5000});
  await chat.reload();
  await chat.locator('.paint-card').last().locator('[role=status]').waitFor({timeout:7500});
  const red=new Uint8Array(192*140*3);
  for(let i=0;i<red.length;i+=3) red[i]=255;
  const body=Buffer.concat([Buffer.from('{"expanded":"red hat","report":null}\n'),
    Buffer.from(encode({data:red,width:192,height:140,channels:3}))]);
  await artist('result',{id:task.id,output:body});
  await image.nth(2).waitFor({timeout:10000});
  const response=await chat.request.get(new URL(await image.nth(2).getAttribute('src'),chat.url()).href);
  const result=decode(await response.body());
  assert.deepEqual([result.width,result.height],[width,height]);
  let changed=0;
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    const i=y*width+x,edit=allowed(x,y);
    if(edit) changed++;
    for(let c=0;c<result.channels;c++) {
      const expected=edit?[255,0,0,255][c]:source[4*i+c];
      assert.equal(result.data[result.channels*i+c],expected,'pixel '+x+','+y+' channel '+c);
    }
  }
  assert.ok(changed>0 && changed<width*height/2);
  assert.equal(turns.length,start+2);
  console.log('Duo crop, brush, erase, undo, cancel, approval and reload passed. Preserved '+(width*height-changed)+' outside pixels.');
}
