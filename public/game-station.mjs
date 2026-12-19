export const stationPrompt = 'สร้างฉากเปิดเกมที่สถานีรถไฟตอนฝนตก ให้มีภาพพื้นหลังหนึ่งภาพ ภาพตัวละครมีนาสีหน้าปกติและสีหน้ากังวลอย่างละภาพ ผู้เล่นเลือกขึ้นรถหรืออยู่ต่อได้ เขียนโค้ดให้สีหน้าเปลี่ยนตามตัวเลือก ตั้งชื่อไฟล์ให้สื่อความหมาย อัปภาพกับโค้ดขึ้น Branch งาน แล้วเปิด Pull Request';

export function station() {
  const shared = {speaker:'มีนา',location:'station',character:'mina',time:'23:40',light:'ไฟสีอำพัน',camera:'medium'};
  const shot = (id,name,text,face,extra) => ({
    ...shared,id,name,text,type:'Dialogue',assets:['station-rain',face],choices:[],...extra
  });
  const opening = shot('platform','ชานชาลาที่ 4','ขบวนสุดท้ายแล้วนะ ถ้าเราขึ้นไปตอนนี้… เธอจะกลับมาอีกไหม','mina-calm',{
    type:'Player Choice',emotion:'ปกติ', choices:[
      {label:'ขึ้นรถไฟ',to:'board',set:{boarded:true}},
      {label:'อยู่ต่อกับมีนา',to:'stay',set:{boarded:false},add:{trust:1}}
    ]
  });
  const train = shot('board','อีกด้านของกระจก','ส่งข่าวมาด้วยนะ ฉันจะรอฟังเสียงรถเที่ยวเช้า','mina-worried',{emotion:'กังวล',when:{boarded:true},ending:true});
  const stay = shot('stay','ใต้ร่มคันเดิม','ขอบคุณที่อยู่ด้วยกัน เดี๋ยวฝนก็ซาแล้ว','mina-calm',{emotion:'ปกติ',when:{boarded:false,trust:1},ending:true});
  const story = {
    title:'ก่อนรถเที่ยวสุดท้าย',style:'ภาพวาดสีน้ำยามค่ำ แสงอุ่นสะท้อนบนพื้นเปียก',variables:{trust:0},
    characters:[{id:'mina',name:'มีนา',appearance:'ผมบ๊อบดำ เสื้อโค้ตมัสตาร์ด ร่มน้ำเงิน',voice:'นุ่ม พูดช้า'}],
    locations:[{id:'station',name:'สถานีรถไฟ',weather:'ฝนตก',time:'กลางคืน',props:'นาฬิกาโบราณ ชานชาลา 4'}],
    chapters:[{id:'last-train',name:'เที่ยวสุดท้าย',scenes:[
      {id:'rain',name:'ฝนกลางคืน',shots:[opening]},
      {id:'farewell',name:'ทางแยก',shots:[train,stay]}
    ]}]
  };
  const portrait = 'Watercolor visual novel portrait of Mina, short straight black bob, mustard coat and blue umbrella. Warm platform light, centered waist up, plain dark teal backdrop, no text. ';
  const plans = [
    {id:'station-rain',role:'background',path:'assets/backgrounds/station-rain.png',size:'1344x768',prompt:'Watercolor visual novel background, midnight train at platform four in heavy rain, amber light, wet reflections, old clock, empty foreground, leave lower third clear for dialogue, no text.'},
    {id:'mina-calm',role:'character',path:'assets/characters/mina-calm.png',size:'768x1024',prompt:portrait+'Calm neutral expression.'},
    {id:'mina-worried',role:'character',path:'assets/characters/mina-worried.png',size:'768x1024',prompt:portrait+'Keep reference identity and framing. Change only expression to worried, eyebrows raised.',refs:['mina-calm']}
  ].map(p => ({kind:'image',negative:'letters, watermark, collage',refs:[],...p}));
  return {story,plans};
}
