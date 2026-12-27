import {useEffect,useState} from 'react';
import {api} from '../services/api';
const WORDS={
 lv:{title:'Servera pārbaude (PROD, tikai lasīšana)',check:'Pārbaudīt Excel serverī',pending:'Izvēlieties failu augstāk.',closed:'Servera pārbaudei izvēlieties slēgtu periodu.',empty:'Nav jaunu kandidātu.',busy:'Pārbaude…',error:'Servera pārbaude neizdevās',ready:'Importam piemērotie',hold:'HOLD',info:'Saglabāšana ir izslēgta. Nekas netiek ierakstīts.',apt:'Dzīvoklis',slot:'Pozīcija',prev:'Iepriekšējais, m³',value:'Jaunais, m³',use:'Patēriņš, m³'},
 en:{title:'Server validation (PROD, read-only)',check:'Verify Excel on server',pending:'Choose the file above.',closed:'Select a closed reporting period for server validation.',empty:'No new candidates.',busy:'Checking…',error:'Server verification failed',ready:'Eligible readings',hold:'HOLD',info:'Commit is disabled. No readings are written.',apt:'Apartment',slot:'Slot',prev:'Previous, m³',value:'New, m³',use:'Consumption, m³'},
 ru:{title:'Серверная проверка (PROD, только чтение)',check:'Проверить Excel на сервере',pending:'Выберите файл выше.',closed:'Для серверной проверки выберите закрытый отчётный период.',empty:'Новых кандидатов нет.',busy:'Сверка…',error:'Ошибка проверки сервера',ready:'Кандидатов',hold:'HOLD',info:'Запись отключена. Никакие показания не сохраняются.',apt:'Квартира',slot:'Позиция',prev:'Предыдущее, м³',value:'Новое, м³',use:'Расход, м³'}
};
export default function PR10K8ServerPreviewOnly({language='lv',period,sourcePayload,onBusyChange}){
 const t=WORDS[language]||WORDS.lv;
 const [result,setResult]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 useEffect(()=>{setResult(null);setError('');},[period?.id,sourcePayload?.source_sha256]);
 useEffect(()=>()=>{onBusyChange?.(false);},[onBusyChange]);
 const review=async()=>{
   if(!sourcePayload||busy||period?.status!=='closed')return;
   setBusy(true);onBusyChange?.(true);setResult(null);setError('');
   try{
     const r=await api('/api/admin/universal-water-import/preview',{method:'POST',body:JSON.stringify(sourcePayload)});
     if(r?.ok!==true||!Array.isArray(r.candidates)||!Array.isArray(r.holds)||r.commit_available!==false||r.write_authorized!==false||
       Number(r.period_id)!==Number(period.id)||r.source_sha256!==sourcePayload.source_sha256)throw Error('READ_ONLY_PREVIEW_REJECTED');
     setResult(r);
   }catch(e){const code=String(e?.message||'PREVIEW_FAILED');setError(/^[A-Z][A-Z0-9_]{2,100}$/.test(code)?code:'PREVIEW_FAILED');}
   finally{setBusy(false);onBusyChange?.(false);}
 };
 return <div style={{padding:'12px 0',borderTop:'1px solid #cbd5e1'}}>
   <h3 style={{fontSize:15,margin:'0 0 8px'}}>{t.title}</h3>
   <button type="button" disabled={!sourcePayload||busy||period?.status!=='closed'} onClick={review}
      style={{padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff',
        fontSize:13,cursor:!sourcePayload||busy||period?.status!=='closed'?'not-allowed':'pointer'}}>{busy?t.busy:t.check}</button>
   {period?.status!=='closed' ? <p style={{fontSize:12}}>{t.closed}</p> : !sourcePayload && <p style={{fontSize:12}}>{t.pending}</p>}
   <p style={{fontSize:12,color:'#92400e'}}>{t.info}</p>
   {error&&<p role="alert" style={{fontSize:12,color:'#b91c1c'}}>{t.error}: {error}</p>}
   {result&&<div><p role="status" style={{fontSize:13}}>{t.ready}: <strong>{result.candidate_count}</strong> · {t.hold}: <strong>{result.holds.length}</strong></p>
     {result.candidates.length===0 ? <p style={{fontSize:12}}>{t.empty}</p> :
     <div style={{maxHeight:320,overflow:'auto'}}><table style={{borderCollapse:'collapse',width:'100%',minWidth:420,fontSize:12}}>
      <thead><tr>{[t.apt,t.slot,t.prev,t.value,t.use].map(x=><th key={x} scope="col" style={{padding:6,textAlign:'left'}}>{x}</th>)}</tr></thead>
      <tbody>{result.candidates.map(c=><tr key={c.source_ordinal}>
       <td style={{padding:6}}>{c.apartment_number}</td><td>{c.source_slot}</td><td>{c.previous_m3}</td><td>{c.reading_m3}</td><td>{c.consumption_m3}</td>
      </tr>)}</tbody>
     </table></div>}
   </div>}
 </div>;
}
