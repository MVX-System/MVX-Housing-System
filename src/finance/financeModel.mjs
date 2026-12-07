const datasets = {'2026-10':{electric:285,water:2.5,heat:80,security:38},'2026-11':{electric:380,water:2.5,heat:85,security:38}};
export const months = Object.keys(datasets);
export const defaults = {units:'95',area:'50',volume:'10',hot:'4'};
export const round = (n,d=2)=>Math.round((n+Number.EPSILON)*10**d)/10**d;
export function model(month, raw) {
  const d=datasets[month]; if(!d) throw new Error('Invalid month');
  const valid=(v,max)=>typeof v==='string' && v.trim()!=='' && /^\d+(\.\d{1,3})?$/.test(v) && Number(v)<=max;
  const units=valid(raw.units,100000)&&Number.isInteger(Number(raw.units))&&Number(raw.units)>0?Number(raw.units):null;
  const area=valid(raw.area,100000)&&Number(raw.area)>0?Number(raw.area):null;
  const volume=valid(raw.volume,100000)?Number(raw.volume):null;
  const hot=valid(raw.hot,100000)&&volume!==null&&Number(raw.hot)<=volume?Number(raw.hot):null;
  const rows=[['operating',.55,area,.21],['reserve',.15,area,0],['waste',null,null,.21],['electric',units===null?null:round(d.electric/units,4),1,.21],['circulation',null,1,.12],['heating',null,area,.12],['commonHeat',null,area,.12],['hot',round(d.heat*.1,4),hot,.12],['water',d.water,volume,.21],['losses',null,1,.21],['land',null,area,0],['security',units===null?null:round(d.security/units,4),1,.21],['adjustment',null,1,0]].map(([key,rate,qty,vat])=>{const net=rate===null||qty===null?null:round(rate*qty);return {key,rate,qty,vat,net,gross:net===null?null:round(net+round(net*vat))};});
  return {d,rows,ready:rows.filter(r=>r.gross!==null).length,total:round(rows.reduce((a,r)=>a+(r.gross??0),0))};
}
