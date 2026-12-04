/** PR-10K.8B5E.5 — accepted local Excel preview plus TEST-only server review.
 * Explicit actions send only synthetic test-source rows via the authenticated API.
 * Prepare writes audit metadata only. TEST Commit requires separate runtime authorization; arbitrary reviewed subset up to 500.
 * React remounts on reporting-period change (key=period.id).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../services/api';
import {ADMIN_REVIEW_PATH,buildReadOnlyAdminReviewRequest,safeAdministratorReviewResponse} from '../utils/externalWaterImportAdminReviewClient.mjs';
import {toggleReadOnlySelection,summarizeUnsubmittedSelection,buildExplicitApprovalRequestOffline} from '../utils/externalWaterImportCommitApprovalDraft.mjs';
import { sha256OfXlsxBuffer,buildB5E5ServerRequest,safeServerPreviewCounts,safePreparedBatch,SERVER_PREVIEW_PATH,SERVER_PREPARE_PATH } from '../utils/externalWaterServerReviewRequest.mjs';
import { parseExternalWaterWorksheet } from '../utils/externalWaterXlsxParser.mjs';
import { readRawExternalWaterWorksheet } from '../utils/externalWaterRawOOXML.mjs';
import {buildIndependentProofRequest,validateIndependentProofResponse} from '../utils/externalWaterSourceProofClient.mjs';
import { assertFilePeriod, buildSourceOnlyPreview, PREVIEW_STATES } from '../utils/externalWaterImportPreviewModel.mjs';
import { buildReadOnlyRegistryMatch } from '../utils/externalWaterRegistryPreview.mjs';

const I18N = {
  lv: {
    title: 'Datu imports', choose: 'Izvēlēties Excel failu',
    warning: 'Priekšskatījums un salīdzināšana ar MVX. Ierakstīšanai vajadzīga atsevišķa TEST atļauja.',
    period: 'Izvēlētais pārskata periods', file: 'Izvēlētais fails', inspecting: 'Notiek faila pārbaude…',
    blocks: 'Dzīvokļu bloki', valid: 'Pareiza formāta rādījumi', blanks: 'Tukšās pozīcijas', invalid: 'Nederīgs formāts',
    hold: 'Jāpārbauda Excel dati (HOLD)', match: 'Jāsalīdzina ar MVX',
    details: 'Parādīt vietējā faila ierakstus administratoram', onlyHold: 'Rādīt tikai HOLD',
    apartment: 'Dzīvoklis', serial: 'Skaitītāja numurs', slot: 'Pozīcija', reading: 'Rādījums, m³',
    status: 'Pārbaudes statuss', reasons: 'Iemesli', clear: 'Notīrīt priekšskatījumu',
    empty: 'Nav rādāmu ierakstu.', truncated: 'Parādītas pirmās 60 rindas no atlases.',
    error: 'Failu nevar apstrādāt', awaiting: 'Izvēlieties .xlsx failu no šīs ierīces; faila ceļš netiek saglabāts.',
    noPeriod: 'Pirms faila izvēles norādiet pārskata periodu.',
    serverTitle:'Servera pārbaude (TEST)', serverCheck:'Pārbaudīt ar TEST serveri', serverPrepare:'Sagatavot importa partiju (tikai audits)', serverNote:'Servera pārbaude pārsūta atlasītos skaitītāju datus uz autorizēto TEST API. Sagatavošana pievieno tikai audita ierakstus. Skaitītāju rādījumi netiek saglabāti.', serverConfirm:'Izveidot TEST audita partiju? Skaitītāju rādījumi NETIKS saglabāti.', serverUnavailable:'TEST servera pārbaudei izvēlieties tikai sintētisku failu ar nosaukumu MVX-TEST-...xlsx un slēgtu periodu.', serverResult:'Servera rezultāti', serverPrepared:'Audita partija sagatavota', serverNoCandidate:'Nav kandidātu sagatavošanai.', serverError:'Servera pārbaude nav izdevusies',
    reviewButton:'Pārskatīt sagatavoto partiju (bez ierakstīšanas)', reviewTitle:'Kandidātu pārbaude — tikai TEST', reviewHint:'Atzīmējiet pozīcijas turpmākai pārbaudei. Šajā posmā nekas netiek apstiprināts vai saglabāts.', reviewSelect:'Atlasīt', reviewSelected:'Atzīmēti', reviewPrev:'Iepriekšējais, m³', reviewNew:'Jaunais, m³', reviewUse:'Patēriņš, m³', reviewDate:'Uzskaites datums', reviewHold:'HOLD (nav atlasāms)', reviewNoCommit:'Commit ir izslēgts. Atlase ir tikai lokāla pārlūkā.', reviewCheckSelection:'Pārbaudīt atlasi (bez ierakstīšanas)', reviewDraftSummary:'Atlases projekts', reviewTotalUse:'Kopējais patēriņš', reviewError:'Neizdevās nolasīt servera pārskatu', pilotCommit:'Ierakstīt atlasītos TEST rādījumus', pilotHint:'TEST: ierakstīšana tikai ar apstiprinājumu. Ievadiet COMMIT TEST N, kur N ir atlasīto rādījumu skaits.', pilotDone:'TEST ieraksti saglabāti', pilotFailed:'TEST Commit nav izpildīts — pārbaudiet statusu, neatkārtojiet akli.',
    matchTitle: 'Salīdzināšana ar MVX (bez saglabāšanas)', matchPending:'MVX dati izvēlētajam periodam vēl nav gatavi',
    matchSourceHold:'Excel HOLD', matchMvxHold:'MVX HOLD', matchExists:'MVX rādījums jau ir', matchSame:'Vienāda vērtība MVX', matchPolicy:'Atbilst, jāapstiprina importa noteikumi',
  },
  en: {
    title: 'Import data', choose: 'Choose Excel file',
    warning: 'Preview and matching with MVX. Writing is TEST-only and requires separate temporary authorization.',
    period: 'Selected reporting period', file: 'Selected file', inspecting: 'Checking file…',
    blocks: 'Apartment blocks', valid: 'Valid-format readings', blanks: 'Blank slots', invalid: 'Invalid format',
    hold: 'Source records requiring review (HOLD)', match: 'Awaiting MVX matching',
    details: 'Show local source records to administrator', onlyHold: 'Show HOLD only',
    apartment: 'Apartment', serial: 'Meter serial', slot: 'Slot', reading: 'Reading, m³',
    status: 'Review status', reasons: 'Reasons', clear: 'Clear preview',
    empty: 'No rows to show.', truncated: 'Showing the first 60 selected rows.',
    error: 'Cannot process file', awaiting: 'Choose an .xlsx file on this device; the path is never stored.',
    noPeriod: 'Select a reporting period before choosing a file.',
    serverTitle:'Server verification (TEST)', serverCheck:'Verify with TEST server', serverPrepare:'Prepare import batch (audit only)', serverNote:'Server verification sends selected meter data to the authenticated TEST API. Prepare creates audit entries only. Meter readings are NOT saved.', serverConfirm:'Create TEST audit batch? No meter readings will be written.', serverUnavailable:'For TEST server verification, choose a synthetic MVX-TEST-...xlsx file and a closed period.', serverResult:'Server decisions', serverPrepared:'Audit batch prepared', serverNoCandidate:'No candidates to prepare.', serverError:'Server verification failed',
    reviewButton:'Review prepared batch (read only)', reviewTitle:'Administrator candidate review — TEST only', reviewHint:'Select rows for future verification. This stage does not approve or save anything.', reviewSelect:'Select', reviewSelected:'Selected', reviewPrev:'Previous, m³', reviewNew:'New, m³', reviewUse:'Consumption, m³', reviewDate:'Accounting date', reviewHold:'HOLD (not selectable)', reviewNoCommit:'Commit is disabled. Selection exists in this browser only.', reviewCheckSelection:'Check selected rows (no write)', reviewDraftSummary:'Unsubmitted selection', reviewTotalUse:'Total consumption', reviewError:'Server read-only review failed', pilotCommit:'Commit selected TEST readings', pilotHint:'TEST only: enter COMMIT TEST N where N is the number of selected readings, then confirm.', pilotDone:'TEST readings committed', pilotFailed:'TEST Commit was not confirmed — check status before retrying.',
    matchTitle: 'MVX meter matching (no saving)', matchPending:'MVX report for this period is not ready',
    matchSourceHold:'Excel HOLD', matchMvxHold:'MVX HOLD', matchExists:'Already in MVX', matchSame:'Same value in MVX', matchPolicy:'Matched, import policy review needed',
  },
  ru: {
    title: 'Импорт данных', choose: 'Выбрать Excel-файл',
    warning: 'Предпросмотр и сопоставление. Запись возможна только после отдельного разрешения TEST-пилота двух показаний.',
    period: 'Выбранный отчётный период', file: 'Выбранный файл', inspecting: 'Проверка файла…',
    blocks: 'Квартирных блоков', valid: 'Показаний корректного формата', blanks: 'Пустых позиций', invalid: 'Некорректный формат',
    hold: 'Требуют проверки Excel (HOLD)', match: 'Ожидают сверки с MVX',
    details: 'Показать администратору записи локального файла', onlyHold: 'Только HOLD',
    apartment: 'Квартира', serial: 'Серийный номер', slot: 'Позиция', reading: 'Показание, м³',
    status: 'Статус проверки', reasons: 'Причины', clear: 'Очистить просмотр',
    empty: 'Нет строк для отображения.', truncated: 'Показаны первые 60 строк выборки.',
    error: 'Не удалось обработать файл', awaiting: 'Выберите .xlsx на этом устройстве; путь не сохраняется.',
    noPeriod: 'Перед выбором файла укажите отчётный период.',
    serverTitle:'Серверная проверка (TEST)', serverCheck:'Сверить с TEST-сервером', serverPrepare:'Подготовить партию (только аудит)', serverNote:'Серверная проверка передаёт выбранные данные счётчиков в авторизованный TEST API. Prepare создаёт только записи аудита. Показания НЕ сохраняются.', serverConfirm:'Создать партию аудита в TEST? Показания в базу записаны НЕ будут.', serverUnavailable:'Для проверки TEST-сервера выберите синтетический файл MVX-TEST-...xlsx и закрытый период.', serverResult:'Решения сервера', serverPrepared:'Партия аудита подготовлена', serverNoCandidate:'Нет кандидатов для подготовки.', serverError:'Ошибка серверной проверки',
    reviewButton:'Проверить подготовленную партию (без записи)', reviewTitle:'Просмотр кандидатов администратором — только TEST', reviewHint:'Отметьте позиции для будущей проверки. На этом этапе ничего не подтверждается и не записывается.', reviewSelect:'Выбрать', reviewSelected:'Отмечено', reviewPrev:'Предыдущее, м³', reviewNew:'Новое, м³', reviewUse:'Расход, м³', reviewDate:'Учётная дата', reviewHold:'HOLD (нельзя выбрать)', reviewNoCommit:'Commit отключён. Выбор сохраняется только в текущем просмотре.', reviewCheckSelection:'Проверить выбор (без записи)', reviewDraftSummary:'Неподтверждённый выбор', reviewTotalUse:'Суммарный расход', reviewError:'Ошибка серверного просмотра', pilotCommit:'Записать выбранные TEST-показания', pilotHint:'Только TEST: для записи введите COMMIT TEST N, где N — количество выбранных показаний, затем подтвердите.', pilotDone:'TEST-показания записаны', pilotFailed:'Commit не подтверждён — проверьте состояние, не повторяйте запись вслепую.',
    matchTitle: 'Сопоставление со счётчиками MVX (без записи)', matchPending:'Отчёт MVX за выбранный период ещё не готов',
    matchSourceHold:'Excel HOLD', matchMvxHold:'MVX HOLD', matchExists:'Уже есть в MVX', matchSame:'Совпадает с MVX', matchPolicy:'Совпадает счётчик, требуется проверка условий импорта',
  },
};

const displayError = err => {
  const code = String(err?.code ?? err?.message ?? 'UNKNOWN_ERROR');
  // Never echo raw XML / library exception text that might contain worksheet data.
  return /^[A-Z][A-Z0-9_]{2,70}$/.test(code) ? code : 'INVALID_OR_UNSUPPORTED_XLSX';
};
const tableCell = {padding:'7px 9px',borderBottom:'1px solid #e5e7eb',textAlign:'left',fontSize:12,verticalAlign:'top'};

export default function ExternalWaterImportPreview({language='lv', period, registryReport=null, onBusyChange=null}) {
  const t = I18N[language] ?? I18N.en;
  const inputRef = useRef(null);
  const sourceBytesRef = useRef(null);
  const sourceBindingRef = useRef(null);
  const [sourceProofPassed,setSourceProofPassed]=useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [parsedSource, setParsedSource] = useState(null);
  const [selectedName, setSelectedName] = useState('');
  const [serverRequest,setServerRequest] = useState(null);
  const serverGeneration=useRef(0);
  const [serverResult,setServerResult] = useState(null);
  const [preparedResult,setPreparedResult] = useState(null);
  const [adminReview,setAdminReview] = useState(null);
  const [selectedOrdinals,setSelectedOrdinals] = useState([]);
  const [selectionDraft,setSelectionDraft] = useState(null);
  const [pilotCommitResult,setPilotCommitResult] = useState(null);
  const [serverBusy,setServerBusy] = useState(false);
  const [serverError,setServerError] = useState('');
  const [error, setError] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [onlyHold, setOnlyHold] = useState(true);
  // Prevent the caller from closing this dialog during file parsing or D1 requests.
  useEffect(() => { onBusyChange?.(busy || serverBusy); }, [busy, serverBusy, onBusyChange]);
  const clear = () => {
    setPreview(null); setParsedSource(null); setError(''); setShowDetails(false); setOnlyHold(true); setSelectedName('');
    serverGeneration.current++;
    sourceBytesRef.current=null;setSourceProofPassed(false);sourceBindingRef.current=null;
    setServerRequest(null); setServerResult(null); setPreparedResult(null); setAdminReview(null); setSelectedOrdinals([]); setSelectionDraft(null); setPilotCommitResult(null); setServerBusy(false); setServerError('');
    if (inputRef.current) inputRef.current.value = '';
  };
  const choose = async event => {
    const file = event.target.files?.[0];
    clear();
    if (!file) return;
    setSelectedName(file.name);
    setBusy(true);
    try {
      if (file.size > 8 * 1024 * 1024 || file.size === 0) throw new Error('FILE_SIZE_OUT_OF_RANGE');
      assertFilePeriod(file.name, period);
      // Exact raw OOXML numeric strings: no SheetJS / IEEE-754 normalization.
      // Pure browser memory; no fetch, upload, or writes.
      const buffer = await file.arrayBuffer();
      const sheet = await readRawExternalWaterWorksheet(buffer);
      const parsed = parseExternalWaterWorksheet(sheet);
      // Digest source bytes without exporting a path or relying on JavaScript floating point.
      const sha = await sha256OfXlsxBuffer(buffer);
      setPreview(buildSourceOnlyPreview(parsed, {fileName:file.name,period}));
      setParsedSource(parsed);
      // Never send the real resident-source Excel to TEST; only explicitly named synthetic fixtures.
      if(period?.status==='closed' && /^MVX-TEST-[^/\\]*\.xlsx$/i.test(file.name))
        {sourceBytesRef.current=buffer;setServerRequest(buildB5E5ServerRequest(parsed,period,sha));}
    } catch (err) {
      setError(displayError(err));
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };
  const verifyServer = async () => {
    if(!serverRequest || serverBusy)return;
    const generation=serverGeneration.current;
    setServerResult(null);setPreparedResult(null);setAdminReview(null);setSelectedOrdinals([]);setSelectionDraft(null);setServerError('');setServerBusy(true);
    try{
      // The same authenticated API client already used by Monthly Report.
      const proofPayload=await buildIndependentProofRequest({buffer:sourceBytesRef.current,serverRequest,hostname:window.location.hostname});
      const proofResponse=await api('/api/admin/external-water-import/source-proof',{method:'POST',body:JSON.stringify(proofPayload)});
      validateIndependentProofResponse(proofResponse);
      sourceBindingRef.current=typeof proofResponse.sourceBindingToken==='string'?proofResponse.sourceBindingToken:null;
      if(generation!==serverGeneration.current)return;
      const response=await api(SERVER_PREVIEW_PATH,{method:'POST',body:JSON.stringify(serverRequest)});
      if(response?.error || response?.ok!==true)throw new Error('SERVER_PREVIEW_REJECTED');
      const counts=safeServerPreviewCounts(response);
      if(generation===serverGeneration.current){setServerResult(counts);setSourceProofPassed(true);}
    }catch{if(generation===serverGeneration.current)setServerError('SERVER_PREVIEW_UNAVAILABLE');}
    finally{if(generation===serverGeneration.current)setServerBusy(false);}
  };
  const prepareAuditOnly = async () => {
    if(!serverResult || !serverRequest || serverBusy || preparedResult)return;
    if(!window.confirm(t.serverConfirm))return;
    const generation=serverGeneration.current;
    setServerError('');setAdminReview(null);setSelectedOrdinals([]);setSelectionDraft(null);setServerBusy(true);
    try{
      // Prepare only; the Commit endpoint is never called by this action.
      const response=await api(SERVER_PREPARE_PATH,{method:'POST',body:JSON.stringify({...serverRequest,source_binding_token:sourceBindingRef.current})});
      if(response?.error || response?.ok!==true)throw new Error('SERVER_PREPARE_REJECTED');
      const prepared=safePreparedBatch(response);
      if(generation===serverGeneration.current)setPreparedResult(prepared);
    }catch{if(generation===serverGeneration.current)setServerError('SERVER_PREPARE_UNAVAILABLE');}
    finally{if(generation===serverGeneration.current)setServerBusy(false);}
  };
  const reviewPreparedReadOnly = async () => {
    if(!preparedResult?.prepared || !serverRequest || serverBusy)return;
    const generation=serverGeneration.current;
    setAdminReview(null);setSelectedOrdinals([]);setSelectionDraft(null);setServerError('');setServerBusy(true);
    try{
      const payload=buildReadOnlyAdminReviewRequest(serverRequest,preparedResult);
      const response=await api(ADMIN_REVIEW_PATH,{method:'POST',body:JSON.stringify(payload)});
      const result=safeAdministratorReviewResponse(response,payload);
      if(generation===serverGeneration.current)setAdminReview(result);
    }catch{if(generation===serverGeneration.current)setServerError('SERVER_ADMIN_REVIEW_UNAVAILABLE');}
    finally{if(generation===serverGeneration.current)setServerBusy(false);}
  };
  const selectCandidate = (ordinal,checked) => {
    if(!adminReview || !adminReview.candidates.some(x=>x.source_ordinal===ordinal))return;
    setSelectionDraft(null);
    setSelectedOrdinals(old=>toggleReadOnlySelection(adminReview,old,ordinal,checked));
  };
  const commitSelectedSyntheticTestReadings = async () => {
    if(serverBusy || pilotCommitResult || !serverRequest || !adminReview ||
       !selectionDraft || selectionDraft.selected_count<1 ||
       selectionDraft.selected_count!==selectedOrdinals.length ||
       serverRequest.period_id!==adminReview.period_id ||
       window.location.hostname!=='mvx-housing-system-test.pages.dev') return;
    if(window.prompt(`${t.pilotHint}\n${selectionDraft.selected_count} / ${selectionDraft.candidate_count} · ${adminReview.reading_date} · ${selectionDraft.total_consumption_m3} m³`) !== `COMMIT TEST ${selectionDraft.selected_count}`) return;
    if(!window.confirm(`${t.pilotCommit}\n${selectionDraft.selected_count} / ${selectionDraft.candidate_count} · ${adminReview.reading_date} · ${selectionDraft.total_consumption_m3} m³`)) return;
    const generation=serverGeneration.current;
    onBusyChange?.(true);
    setServerBusy(true);setServerError('');
    try {
      const payload=buildExplicitApprovalRequestOffline({review:adminReview,ordinals:selectedOrdinals,source:serverRequest,confirmed:true});
      const result=await api('/api/admin/external-water-import/commit',{method:'POST',body:JSON.stringify(payload)});
      if(result?.ok!==true || result?.committed!==true || result?.inserted_count!==selectionDraft.selected_count ||
         result?.reading_date!==adminReview.reading_date || result?.batch_id!==adminReview.batch_id) {
        throw new Error('TEST_PILOT_COMMIT_REJECTED');
      }
      if(generation===serverGeneration.current) setPilotCommitResult({batch_id:result.batch_id,inserted_count:selectionDraft.selected_count,reading_date:result.reading_date});
    } catch { if(generation===serverGeneration.current) setServerError('TEST_PILOT_COMMIT_UNCERTAIN_CHECK_BEFORE_RETRY'); }
    finally { if(generation===serverGeneration.current) setServerBusy(false); }
  };
  const matched=useMemo(() => {
    if(!parsedSource || !period)return null;
    try{return buildReadOnlyRegistryMatch(parsedSource,registryReport,period);}
    catch{return {ready:false,reason:'REGISTRY_PREVIEW_UNAVAILABLE',writeAuthorized:false};}
  }, [parsedSource,registryReport,period]);
  const shownRows=matched?.ready ? matched.rows : preview?.rows ?? [];
  const filtered = onlyHold ? shownRows.filter(r=>r.status===PREVIEW_STATES.HOLD || r.status==='HOLD_MVX') : shownRows;
  const visible = filtered.slice(0,60);
  return <section aria-label={t.title} style={{padding:16,border:'1px solid #cbd5e1',borderRadius:14,margin:'18px 0',background:'#fff'}}>
    <h2 style={{fontSize:17,margin:'0 0 10px'}}>{t.title}</h2>
    <p style={{fontSize:13,margin:'8px 0',color:'#374151'}}>{t.warning}</p>
    <p style={{fontSize:13}}>{t.period}: <strong>{period ? `${String(period.period_month).padStart(2,'0')}.${period.period_year}` : '—'}</strong></p>
    <label style={{fontSize:13,fontWeight:650,display:'block',marginBottom:6}} htmlFor="mvx-pr10k8-source-file">{t.choose}</label>
    <input id="mvx-pr10k8-source-file" ref={inputRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={choose} disabled={busy || !period} aria-label={t.choose}
      style={{position:'absolute',width:1,height:1,padding:0,margin:-1,overflow:'hidden',clip:'rect(0,0,0,0)',whiteSpace:'nowrap',border:0}} />
    <div style={{display:'flex',flexWrap:'wrap',gap:10,alignItems:'center'}}>
      <button type="button" disabled={busy || !period} onClick={()=>inputRef.current?.click()}
        style={{background:'#fff',border:'1px solid #94a3b8',borderRadius:8,padding:'7px 11px',fontSize:13,cursor:busy || !period?'not-allowed':'pointer'}}>{t.choose}</button>
      {selectedName && <span style={{fontSize:12,color:'#334155',overflowWrap:'anywhere'}}>{selectedName}</span>}
    </div>
    {!period && <p style={{color:'#b91c1c',fontSize:12}}>{t.noPeriod}</p>}
    {!preview && !busy && !error && <p style={{color:'#6b7280',fontSize:12}}>{t.awaiting}</p>}
    {busy && <p role="status" style={{fontSize:13}}>{t.inspecting}</p>}
    {error && <p role="alert" style={{color:'#b91c1c',fontSize:13}}>{t.error}: {error}</p>}
    {preview && <>

      <div style={{display:'flex',flexWrap:'wrap',gap:12,fontSize:13,marginTop:10}}>
        {[[t.blocks,preview.sourceStats.apartmentBlocks],[t.valid,preview.counts.validFormat],
          [t.blanks,preview.counts.skippedBlanks],[t.invalid,preview.counts.invalidFormat],
          [t.hold,preview.counts.holdSource],[t.match,preview.counts.awaitingMvxMatch]
        ].map(([label,value])=><div key={label} style={{border:'1px solid #e5e7eb',padding:'8px 10px',borderRadius:8}}><div style={{fontSize:11,color:'#6b7280'}}>{label}</div><strong style={{fontVariantNumeric:'tabular-nums'}}>{value}</strong></div>)}
      </div>
      <div style={{marginTop:14,padding:10,border:'1px solid #d1d5db',borderRadius:8}}>
        <strong style={{fontSize:13}}>{t.matchTitle}</strong>
        {!matched?.ready ? <p style={{fontSize:12}}>{t.matchPending}</p> :
          <div style={{display:'flex',flexWrap:'wrap',gap:12,marginTop:8,fontSize:12}}>
            {[[t.matchSourceHold,matched.counts.sourceHold],[t.matchMvxHold,matched.counts.mvxHold],
              [t.matchExists,matched.counts.exists],[t.matchSame,matched.counts.same],
              [t.matchPolicy,matched.counts.pendingPolicy]].map(([name,num])=><span key={name}>{name}: <strong>{num}</strong></span>)}
          </div>}
      </div>
      <div style={{marginTop:14,padding:10,border:'1px solid #cbd5e1',borderRadius:8}}>
        <strong style={{fontSize:13}}>{t.serverTitle}</strong>
        <p style={{fontSize:12}}>{t.serverNote}</p>
        {!serverRequest && <p style={{fontSize:12}}>{t.serverUnavailable}</p>}
        <button type="button" onClick={verifyServer} disabled={serverBusy || !serverRequest}
          style={{marginRight:8,padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff'}}>{t.serverCheck}</button>
        <button type="button" onClick={prepareAuditOnly} disabled={serverBusy || !serverResult || !!preparedResult || serverResult.MATCHED_PENDING_POLICY===0}
          style={{padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff'}}>{t.serverPrepare}</button>
        {sourceProofPassed && <p role="status" style={{fontSize:12,color:"#166534"}}>TEST XLSX: server SHA-256 + independent OOXML parsing + browser row comparison PASS. External workbook references remain unverified; HOLD unchanged.</p>}
        {serverResult && <div role="status" style={{marginTop:8,fontSize:12}}>{t.serverResult}: {Object.entries(serverResult).map(([k,v])=>`${k}: ${v}`).join(' · ')}</div>}
        {preparedResult && <p role="status" style={{fontSize:12}}>{preparedResult.prepared ? `${t.serverPrepared}: ${preparedResult.candidate_count}` : t.serverNoCandidate}</p>}
        {preparedResult?.prepared && <div style={{marginTop:10}}>
          <button type="button" onClick={reviewPreparedReadOnly} disabled={serverBusy || !serverRequest}
            style={{padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff'}}>{t.reviewButton}</button>
          {adminReview && <div style={{marginTop:10,padding:10,border:'1px solid #cbd5e1',borderRadius:8}}>
            <strong style={{fontSize:13}}>{t.reviewTitle}</strong>
            <p style={{fontSize:12}}>{t.reviewHint}</p>
            <p style={{fontSize:12}}>{t.reviewDate}: <strong>{adminReview.reading_date}</strong> · {t.reviewHold}: <strong>{adminReview.hold_count}</strong> · {t.reviewSelected}: <strong>{selectedOrdinals.length} / {adminReview.candidate_count}</strong></p>
            <div style={{maxHeight:400,overflow:'auto'}}><table style={{borderCollapse:'collapse',width:'100%',minWidth:770}}>
              <thead><tr>{[t.reviewSelect,t.apartment,t.slot,t.serial,t.reviewPrev,t.reviewNew,t.reviewUse].map(x=><th key={x} style={tableCell}>{x}</th>)}</tr></thead>
              <tbody>{adminReview.candidates.map(c=><tr key={c.source_ordinal}>
                <td style={tableCell}><input type="checkbox" aria-label={`${t.reviewSelect}: ${c.source_ordinal}`} disabled={!!pilotCommitResult||serverBusy} checked={selectedOrdinals.includes(c.source_ordinal)} onChange={event=>selectCandidate(c.source_ordinal,event.target.checked)} /></td>
                <td style={tableCell}>{c.apartment_number}</td><td style={tableCell}>{c.source_slot}</td><td style={tableCell}>{c.serial_number}</td>
                <td style={tableCell}>{c.previous_m3}</td><td style={tableCell}>{c.reading_m3}</td><td style={tableCell}>{c.consumption_m3}</td>
              </tr>)}</tbody>
            </table></div>
            <button type="button" disabled={serverBusy||selectedOrdinals.length===0}
              onClick={()=>setSelectionDraft(summarizeUnsubmittedSelection(adminReview,selectedOrdinals))}
              style={{marginTop:10,padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff'}}>{t.reviewCheckSelection}</button>
            {selectionDraft && <p role="status" style={{fontSize:12}}>{t.reviewDraftSummary}: <strong>{selectionDraft.selected_count} / {selectionDraft.candidate_count}</strong> · {t.reviewTotalUse}: <strong>{selectionDraft.total_consumption_m3} m³</strong> · {t.reviewDate}: <strong>{selectionDraft.reading_date}</strong></p>}
            {serverRequest?.period_id===adminReview.period_id &&
              <div style={{marginTop:10,padding:9,border:'1px solid #d1d5db',borderRadius:8}}>
                <p style={{fontSize:12}}>{t.pilotHint}</p>
                <button type="button" onClick={commitSelectedSyntheticTestReadings}
                  disabled={serverBusy||!!pilotCommitResult||!selectionDraft?.selected_count||selectionDraft.selected_count!==selectedOrdinals.length}
                  style={{padding:'7px 11px',border:'1px solid #94a3b8',borderRadius:8,background:'#fff'}}>{t.pilotCommit}</button>
                {pilotCommitResult && <p role="status" style={{fontSize:12,fontWeight:650}}>{t.pilotDone}: {pilotCommitResult.inserted_count} · {pilotCommitResult.reading_date}</p>}
              </div>}
            {!pilotCommitResult && (serverRequest?.period_id!==adminReview.period_id || !adminReview.reading_date) && <p style={{fontSize:12,fontWeight:650}}>{t.reviewNoCommit}</p>}
          </div>}
        </div>}
        {serverError && <p role="alert" style={{fontSize:12,color:'#b91c1c'}}>{t.serverError}: {serverError}</p>}
      </div>
      <label style={{display:'block',fontSize:13,marginTop:12}}>
        <input type="checkbox" checked={showDetails} onChange={event=>setShowDetails(event.target.checked)} /> {t.details}
      </label>
      {showDetails && <>
        <label style={{display:'block',fontSize:12,margin:'10px 0'}}>
          <input type="checkbox" checked={onlyHold} onChange={event=>setOnlyHold(event.target.checked)} /> {t.onlyHold}
        </label>
        <div style={{maxHeight:430,overflow:'auto'}}>
          <table style={{borderCollapse:'collapse',width:'100%',minWidth:680}}><thead><tr>
            {[t.apartment,t.slot,t.serial,t.reading,t.status,t.reasons].map(label=><th scope="col" key={label} style={tableCell}>{label}</th>)}
          </tr></thead><tbody>{visible.map((row,i)=><tr key={`${row.source_row}-${row.source_slot}-${i}`}>
            <td style={tableCell}>{row.apartment_number || '—'}</td>
            <td style={tableCell}>{row.source_slot}</td>
            <td style={tableCell}>{row.serial_number || '—'}</td>
            <td style={tableCell}>{row.reading_value ?? '—'}</td>
            <td style={tableCell}>{row.status}</td>
            <td style={tableCell}>{row.reasons.join(', ') || '—'}</td>
          </tr>)}</tbody></table>
        </div>
        {!visible.length && <p style={{fontSize:12}}>{t.empty}</p>}
        {filtered.length > visible.length && <p style={{fontSize:12}}>{t.truncated}</p>}
      </>}
      <button type="button" onClick={clear} style={{marginTop:14,padding:'7px 11px',border:'1px solid #9ca3af',borderRadius:8,background:'#fff'}}>{t.clear}</button>
    </>}
  </section>;
}
