const {onCall,HttpsError}=require("firebase-functions/v2/https");
const {initializeApp}=require("firebase-admin/app");
const {getDatabase}=require("firebase-admin/database");
initializeApp();
const db=getDatabase();
const now=()=>Date.now();
const userRef=uid=>db.ref("users/"+uid);
function requireUser(req){if(!req.auth)throw new HttpsError("unauthenticated","Нужен анонимный вход.");return req.auth.uid}
function cleanNick(v){return String(v||"Аноним").trim().replace(/[<>\u0000-\u001f]/g,"").slice(0,25)||"Аноним"}
function moderation(text){
 const t=String(text||"").toLowerCase().replace(/ё/g,"е");
 const contact=/(telegram|телеграм|теле\s*грам|tg\b|тг\b|@\w{3,}|instagram|инстаграм|whatsapp|ватсап|discord|дискорд|номер|позвони|напиши\s+мне\s+в|мой\s+аккаунт)/i.test(t);
 const phone=/(?:\+?\d[\s().-]*){8,}/.test(t);
 const adult=/(18\s*\+|18\s*лет|секс|порно|интим|эротик|обнажен|гол(?:ая|ый|ые)|нюдс)/i.test(t);
 const violence=/(убью|убить|убийств|изнасил|пытк|угрожаю|напад|взорв|расстрел|зареж|насили)/i.test(t);
 const hate=/(нацист|нацизм|террор|экстремист|расист|геноцид|вербу|пропаганд.*ненавист)/i.test(t);
 return contact||phone||adult||violence||hate;
}
function restriction(strikes){
 if(strikes===1)return {kind:"warning",notice:"Сообщение удалено: оно нарушает правила. Прочитай правила анонимного чата. Следующее нарушение приведёт к муту."};
 if(strikes===2)return {kind:"mute",duration:10*60*1000,notice:"Мут на 10 минут за повторное нарушение."};
 if(strikes===3)return {kind:"mute",duration:60*60*1000,notice:"Мут на 1 час."};
 if(strikes===4)return {kind:"mute",duration:24*60*60*1000,notice:"Мут на 1 день."};
 if(strikes===5)return {kind:"ban",duration:7*24*60*60*1000,notice:"Блокировка на 7 дней."};
 return {kind:"ban",duration:0,notice:"Аккаунт заблокирован навсегда за повторные нарушения."};
}
async function checkStatus(uid){
 const snap=await userRef(uid).child("moderation").get(),m=snap.val()||{};
 if(m.permanent)throw new HttpsError("permission-denied","Аккаунт заблокирован навсегда.");
 if(m.until&&m.until>now())throw new HttpsError("permission-denied","Отправка сообщений временно ограничена до "+new Date(m.until).toLocaleString("ru-RU")+".");
}
exports.setNick=onCall(async req=>{const uid=requireUser(req);const nick=cleanNick(req.data?.nick);await userRef(uid).child("nick").set(nick);return {nick}});
exports.startSearch=onCall(async req=>{
 const uid=requireUser(req);await checkStatus(uid);
 if(req.data?.ageConfirmed!==true)throw new HttpsError("failed-precondition","Подтверди возрастную группу 13–17 лет.");
 const nick=cleanNick(req.data?.nick);await userRef(uid).child("nick").set(nick);
 const active=await userRef(uid).child("activeMatch").get();if(active.exists())return {status:"matched",matchId:active.val()};
 const waiting=db.ref("waiting");let partner=null;
 const tx=await waiting.transaction(current=>{
  const q=current||{};partner=null;
  for(const [id,item] of Object.entries(q)){if(id!==uid&&item&&now()-(item.createdAt||0)<120000){partner=id;break}}
  if(partner)delete q[partner];else q[uid]={createdAt:now(),nick};
  return q;
 });
 if(!tx.committed)throw new HttpsError("aborted","Не удалось начать поиск.");
 if(!partner)return {status:"waiting"};
 const partnerData=(await userRef(partner).get()).val()||{};
 const matchRef=db.ref("matches").push(),matchId=matchRef.key;
 const participants={[uid]:true,[partner]:true};
 await matchRef.set({participants,names:{[uid]:nick,[partner]:cleanNick(partnerData.nick)},createdAt:now(),state:"active",messages:{}});
 await Promise.all([userRef(uid).child("activeMatch").set(matchId),userRef(partner).child("activeMatch").set(matchId)]);
 return {status:"matched",matchId};
});
exports.stopSearch=onCall(async req=>{const uid=requireUser(req);await db.ref("waiting/"+uid).remove();return {status:"stopped"}});
exports.sendMessage=onCall(async req=>{
 const uid=requireUser(req);await checkStatus(uid);
 const matchId=String(req.data?.matchId||"");const text=String(req.data?.text||"").trim();
 if(!matchId||!text||text.length>700)throw new HttpsError("invalid-argument","Проверь текст сообщения.");
 const matchSnap=await db.ref("matches/"+matchId).get(),m=matchSnap.val();
 if(!m||m.state!=="active"||!m.participants?.[uid])throw new HttpsError("permission-denied","Этот разговор уже завершён.");
 if(moderation(text)){
  const modRef=userRef(uid).child("moderation");let strikes=0;
  await modRef.transaction(v=>{v=v||{};strikes=(v.strikes||0)+1;const r=restriction(strikes);return {...v,strikes,lastViolationAt:now(),lastReason:"Нарушение правил чата",kind:r.kind,until:r.duration?now()+r.duration:0,permanent:strikes>=6};});
  const r=restriction(strikes);
  return {blocked:true,notice:r.notice,strikes,kind:r.kind,until:r.duration?now()+r.duration:0};
 }
 await db.ref("matches/"+matchId+"/messages").push({from:uid,text,ts:now()});
 return {sent:true};
});
exports.endChat=onCall(async req=>{
 const uid=requireUser(req),matchId=String(req.data?.matchId||"");
 const r=db.ref("matches/"+matchId),snap=await r.get(),m=snap.val();
 if(!m||!m.participants?.[uid])return {ended:true};
 await r.update({state:"ended",endedAt:now()});
 await Promise.all(Object.keys(m.participants).map(id=>userRef(id).child("activeMatch").remove()));
 return {ended:true};
});
exports.ratePartner=onCall(async req=>{
 const uid=requireUser(req),matchId=String(req.data?.matchId||""),rating=Number(req.data?.rating);
 if(![1,-1].includes(rating))throw new HttpsError("invalid-argument","Некорректная оценка.");
 const snap=await db.ref("matches/"+matchId).get(),m=snap.val();
 if(!m||!m.participants?.[uid])throw new HttpsError("permission-denied","Разговор не найден.");
 const partner=Object.keys(m.participants).find(x=>x!==uid);if(!partner)throw new HttpsError("failed-precondition","Собеседник не найден.");
 await db.ref("ratings/"+partner+"/"+uid).set({rating,ts:now()});return {saved:true};
});
exports.reportPartner=onCall(async req=>{
 const uid=requireUser(req),matchId=String(req.data?.matchId||""),reason=String(req.data?.reason||"Нарушение правил").slice(0,300);
 const snap=await db.ref("matches/"+matchId).get(),m=snap.val();
 if(!m||!m.participants?.[uid])throw new HttpsError("permission-denied","Разговор не найден.");
 const partner=Object.keys(m.participants).find(x=>x!==uid);
 await db.ref("reports").push({reporter:uid,reported:partner,matchId,reason,ts:now(),status:"new"});
 return {reported:true};
});
