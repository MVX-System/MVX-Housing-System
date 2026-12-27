/** MVX PR10K.8 universal strict one-worksheet OOXML parser.
 * Based on the R23.5D.2 offline tested ZIP/XML decoder, adapted to the
 * existing R23.4C.1 worksheet parser. No month/pinned-value assumptions.
 * Exact XLSX bytes must be hashed by the calling route before interpretation.
 */
const fail=code=>{const e=new Error(code);e.code=code;throw e;};
const check=(x,c)=>{if(!x)fail(c);};
const NAME=/^[A-Za-z_][A-Za-z0-9._:-]*$/;
const PATH=/^[A-Za-z0-9_.\/[\]-]{1,200}$/;
const SLOT_NAMES=['A1','A2','A3','K1','K2','K3'];
const SLOT_COLS=['I','J','K','L','M','N'];
const textDecoder=new TextDecoder('utf-8',{fatal:true});
const MAX_BYTES=8_000_000, MAX_ENTRIES=200, MAX_TOTAL=24_000_000;
const MAX_MEMBER=8_000_000, MAX_NODES=100_000, MAX_DEPTH=80, MAX_CELLS=12_000;
const u16=(dv,p)=>dv.getUint16(p,true),u32=(dv,p)=>dv.getUint32(p,true);
function crc32(bytes){let crc=0xffffffff;for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;}
function pathAllowed(name){return PATH.test(name)&&!name.startsWith('/')&&!name.includes('\\')&&
  !name.split('/').some(s=>s===''||s==='.'||s==='..');}
function parseDirectory(bytes){
  check(bytes instanceof Uint8Array && bytes.length>=100 && bytes.length<=MAX_BYTES,'ZIP_BYTES_INVALID');
  const dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let end=-1;
  for(let p=bytes.length-22;p>=Math.max(0,bytes.length-65557);p--){
    if(u32(dv,p)===0x06054b50 && p+22+u16(dv,p+20)===bytes.length){end=p;break;}
  }
  check(end>=0,'ZIP_END_RECORD_INVALID');
  check(u16(dv,end+4)===0 && u16(dv,end+6)===0,'ZIP_MULTIDISK_REJECTED');
  const count=u16(dv,end+10),countDisk=u16(dv,end+8),cdSize=u32(dv,end+12),cdOffset=u32(dv,end+16);
  check(count>0 && count<=MAX_ENTRIES && count===countDisk && count!==0xffff &&
    cdSize!==0xffffffff && cdOffset!==0xffffffff && cdOffset+cdSize===end,'ZIP_DIRECTORY_INVALID');
  let p=cdOffset,total=0;const out=new Map(),segments=[];
  for(let i=0;i<count;i++){
    check(p+46<=end && u32(dv,p)===0x02014b50,'ZIP_CENTRAL_INVALID');
    const versionNeeded=u16(dv,p+6),flags=u16(dv,p+8),method=u16(dv,p+10),
      expectedCrc=u32(dv,p+16),packed=u32(dv,p+20),unpacked=u32(dv,p+24),
      nameLen=u16(dv,p+28),extraLen=u16(dv,p+30),commentLen=u16(dv,p+32),
      localOffset=u32(dv,p+42),externalAttr=u32(dv,p+38);
    const next=p+46+nameLen+extraLen+commentLen;
    check(next<=end && nameLen>0,'ZIP_CENTRAL_BOUNDS');
    check(versionNeeded<45 && localOffset!==0xffffffff && packed!==0xffffffff &&
      unpacked!==0xffffffff,'ZIP64_REJECTED');
    check((flags & ~0x080e)===0 && (method===0 || method===8),'ZIP_METHOD_OR_FLAGS_REJECTED');
    // Reject Unix symlinks. No file member is used as a filesystem path.
    check(((externalAttr>>>16)&0xf000)!==0xa000,'ZIP_SYMLINK_REJECTED');
    let name;try{name=textDecoder.decode(bytes.subarray(p+46,p+46+nameLen));}
    catch{fail('ZIP_NAME_UTF8_INVALID');}
    check(pathAllowed(name)&&!out.has(name),'ZIP_DUPLICATE_OR_UNSAFE_PATH');
    total+=unpacked;
    check(unpacked<=MAX_MEMBER && total<=MAX_TOTAL && packed<=MAX_BYTES &&
      (unpacked===0 || (packed>0 && unpacked/packed<=1000)),'ZIP_MEMBER_LIMIT');
    check(localOffset+30<=cdOffset && u32(dv,localOffset)===0x04034b50,'ZIP_LOCAL_HEADER_INVALID');
    const lFlags=u16(dv,localOffset+6),lMethod=u16(dv,localOffset+8),
      lNameLen=u16(dv,localOffset+26),lExtra=u16(dv,localOffset+28);
    check(lFlags===flags && lMethod===method && lNameLen===nameLen,'ZIP_LOCAL_CENTRAL_MISMATCH');
    check(bytes.subarray(localOffset+30,localOffset+30+nameLen).every((b,j)=>b===bytes[p+46+j]),'ZIP_LOCAL_NAME_MISMATCH');
    if(!(flags&8))check(u32(dv,localOffset+14)===expectedCrc &&
      u32(dv,localOffset+18)===packed && u32(dv,localOffset+22)===unpacked,'ZIP_LOCAL_META_MISMATCH');
    const start=localOffset+30+lNameLen+lExtra;
    check(start+packed<=cdOffset,'ZIP_PAYLOAD_OUT_OF_BOUNDS');
    segments.push([localOffset,start+packed]);
    out.set(name,{start,packed,unpacked,method,crc:expectedCrc});p=next;
  }
  check(p===end,'ZIP_DIRECTORY_SIZE_MISMATCH');
  segments.sort((a,b)=>a[0]-b[0]);
  for(let i=1;i<segments.length;i++)check(segments[i-1][1]<=segments[i][0],'ZIP_OVERLAPPING_MEMBERS');
  return out;
}
async function readMember(bytes,entries,name){
  const e=entries.get(name);check(e,'OOXML_REQUIRED_MEMBER_MISSING');
  const compressed=bytes.subarray(e.start,e.start+e.packed);let output;
  if(e.method===0)output=compressed;
  else{
    check(typeof DecompressionStream==='function' && typeof Blob==='function','RAW_DEFLATE_API_UNAVAILABLE');
    let reader;
    try{reader=new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();}
    catch{fail('RAW_DEFLATE_API_UNAVAILABLE');}
    const chunks=[];let total=0;
    try{
      while(true){const {value,done}=await reader.read();if(done)break;
        total+=value.byteLength;
        if(total>e.unpacked||total>MAX_MEMBER){await reader.cancel();fail('ZIP_INFLATE_LIMIT');}
        chunks.push(value);
      }
    }catch(ex){if(ex?.code)throw ex;fail('ZIP_INFLATE_FAILED');}
    output=new Uint8Array(total);let at=0;
    for(const chunk of chunks){output.set(chunk,at);at+=chunk.byteLength;}
  }
  check(output.length===e.unpacked && crc32(output)===e.crc,'ZIP_CRC_OR_LENGTH_MISMATCH');
  try{return textDecoder.decode(output);}catch{fail('OOXML_UTF8_INVALID');}
}
function entityDecode(raw){
  // Decode only the XML predefined entities and numeric references. Never expand DTD.
  const entity=/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;
  const cleaned=raw.replace(entity,(_,s)=>{
    if(s==='amp')return '&';if(s==='lt')return '<';if(s==='gt')return '>';
    if(s==='quot')return '"';if(s==='apos')return "'";
    const n=s.startsWith('#x')?parseInt(s.slice(2),16):parseInt(s.slice(1),10);
    check(n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)&&
      (n===9||n===10||n===13||n>=32)&&!(n>=0xfffe&&n<=0xffff),'XML_ENTITY_INVALID');
    return String.fromCodePoint(n);
  });
  // Do not reject an escaped &amp; which decodes to literal '&'; verify all original
  // ampersands were recognized, without rescanning the decoded result.
  check(raw.replace(entity,'').indexOf('&')===-1,'XML_ENTITY_UNKNOWN');
  return cleaned;
}
function parseAttrs(raw){
  const out=Object.create(null);let i=0,ct=0;
  while(i<raw.length){
    while(i<raw.length && /\s/.test(raw[i]))i++;
    if(i===raw.length)break;
    const m=/^[A-Za-z_][A-Za-z0-9._:-]*/.exec(raw.slice(i));
    check(m,'XML_ATTRIBUTE_INVALID');const key=m[0];i+=key.length;
    while(i<raw.length && /\s/.test(raw[i]))i++;
    check(raw[i]==='=','XML_ATTRIBUTE_EQUALS_REQUIRED');i++;
    while(i<raw.length && /\s/.test(raw[i]))i++;
    const q=raw[i];check(q==='"'||q==="'",'XML_ATTRIBUTE_QUOTE_REQUIRED');i++;
    const start=i;while(i<raw.length && raw[i]!==q)i++;
    check(i<raw.length && i-start<20000,'XML_ATTRIBUTE_UNTERMINATED');
    check(!(key in out),'XML_DUPLICATE_ATTRIBUTE');out[key]=entityDecode(raw.slice(start,i));i++;
    check(++ct<=60,'XML_TOO_MANY_ATTRIBUTES');
    if(i<raw.length)check(/\s/.test(raw[i]),'XML_ATTRIBUTE_SEPARATOR_MISSING');
  }
  return out;
}
function parseXML(xml,requiredRoot){
  check(typeof xml==='string' && xml.length<=MAX_MEMBER,'XML_SIZE_INVALID');
  check(!xml.includes('\u0000'),'XML_NUL_REJECTED');
  // Strict XML subset used by the pinned workbook; fail closed on DTD, CDATA,
  // comments and arbitrary processing instructions.
  let i=0,nodes=0,root=null;const stack=[];
  while(i<xml.length){
    if(xml[i]!=='<'){
      const j=xml.indexOf('<',i),end=j===-1?xml.length:j;
      if(end>i){const s=entityDecode(xml.slice(i,end));
        if(stack.length){const top=stack[stack.length-1];top.text+=s;
          check(top.text.length<=MAX_MEMBER,'XML_TEXT_TOO_LONG');}
        else check(s.trim()==='','XML_OUTSIDE_ROOT_TEXT');}
      i=end;continue;
    }
    if(xml.startsWith('<?xml ',i) && i===0){const j=xml.indexOf('?>',i+6);check(j>=0 && j<300,'XML_DECL_INVALID');i=j+2;continue;}
    check(!xml.startsWith('<!',i) && !xml.startsWith('<?',i),'XML_DOCTYPE_OR_PROCESSING_INSTRUCTION_REJECTED');
    let j=i+1,quote=null;
    while(j<xml.length){const c=xml[j];if(quote){if(c===quote)quote=null;}
      else if(c==='"'||c==="'")quote=c;
      else if(c==='>')break;j++;}
    check(j<xml.length,'XML_TAG_NOT_CLOSED');
    let body=xml.slice(i+1,j).trim();i=j+1;
    if(body.startsWith('/')){
      const name=body.slice(1).trim();check(NAME.test(name)&&stack.length,'XML_CLOSE_INVALID');
      const done=stack.pop();check(done.name===name,'XML_UNBALANCED_TAG');
      continue;
    }
    const self=body.endsWith('/');if(self)body=body.slice(0,-1).trim();
    const match=/^([A-Za-z_][A-Za-z0-9._:-]*)(?=\s|$)/.exec(body);
    check(match,'XML_TAG_INVALID');
    const name=match[1];const attrs=parseAttrs(body.slice(name.length));
    const obj={name,attrs,children:[],text:''};
    check(++nodes<=MAX_NODES && stack.length<MAX_DEPTH,'XML_NODE_OR_DEPTH_LIMIT');
    if(stack.length)stack[stack.length-1].children.push(obj);
    else{check(root===null,'XML_MULTIPLE_ROOTS');root=obj;}
    if(!self)stack.push(obj);
  }
  check(stack.length===0 && root && root.name===requiredRoot,'XML_ROOT_OR_STRUCTURE_INVALID');
  return root;
}
const kids=(n,name)=>n.children.filter(c=>c.name===name);
function find(n,name){const all=kids(n,name);check(all.length===1,'OOXML_CHILD_MISSING_OR_DUPLICATED');return all[0];}
function descendants(n,name){const out=[];for(const c of n.children){if(c.name===name)out.push(c);out.push(...descendants(c,name));}return out;}
function concatTexts(n){return descendants(n,'t').map(x=>x.text).join('');}
function scalarChild(n,name){const a=kids(n,name);check(a.length<=1,'OOXML_DUPLICATE_CELL_CHILD');return a.length?a[0].text:null;}
function getSheetPath(wb,rels,entries){
  const ss=find(wb,'sheets'),sheets=kids(ss,'sheet');check(sheets.length===1,'OOXML_ONE_SHEET_REQUIRED');
  const id=sheets[0].attrs['r:id'];check(typeof id==='string','OOXML_SHEET_RID_INVALID');
  const relation=kids(rels,'Relationship').filter(r=>r.attrs.Id===id);
  check(relation.length===1 && relation[0].attrs.TargetMode!=='External' &&
    relation[0].attrs.Type?.endsWith('/worksheet'),'OOXML_WORKSHEET_REL_INVALID');
  const target=relation[0].attrs.Target;
  check(typeof target==='string' && /^[A-Za-z0-9_./-]+$/.test(target),'OOXML_SHEET_PATH_INVALID');
  const chunks=(target.startsWith('/')?target.slice(1):'xl/'+target).split('/'), resolved=[];
  for(const s of chunks){if(!s||s==='.')continue;if(s==='..'){check(resolved.length>0,'OOXML_SHEET_PATH_TRAVERSAL');resolved.pop();}
    else resolved.push(s);}
  const sheetPath=resolved.join('/');
  check(/^xl\/worksheets\/[A-Za-z0-9_.-]+\.xml$/.test(sheetPath) && entries.has(sheetPath), 'OOXML_WORKSHEET_PATH_REJECTED');
  return sheetPath;
}
function sharedTexts(root){
  const si=kids(root,'si');check(si.length<10000,'OOXML_SHARED_STRING_LIMIT');
  return si.map(item=>{const s=concatTexts(item);check(s.length<=20000,'OOXML_SHARED_ITEM_TOO_LONG');return s;});
}
function parseCells(sheet,shared){
  const data=find(sheet,'sheetData'),cells=new Map();let total=0,lastRow=0;
  for(const row of kids(data,'row')){
    const rn=Number(row.attrs.r);check(Number.isSafeInteger(rn)&&rn>0&&rn<=800&&rn>=lastRow,'OOXML_ROW_ORDER');lastRow=rn;
    for(const c of kids(row,'c')){
      const addr=c.attrs.r;
      check(typeof addr==='string'&&/^[A-Z]{1,3}[1-9][0-9]*$/.test(addr),'OOXML_CELL_REFERENCE_INVALID');
      check(++total<=MAX_CELLS,'OOXML_CELL_COUNT_LIMIT');
      const cellRow=Number(/\d+$/.exec(addr)[0]);check(cellRow===rn,'OOXML_CELL_ROW_MISMATCH');
      if(!/^(?:A|B|I|J|K|L|M|N)[1-9][0-9]*$/.test(addr))continue;
      check(!cells.has(addr),'OOXML_DUPLICATE_CELL');
      const t=c.attrs.t||'n',v=scalarChild(c,'v'),f=kids(c,'f').length>0;
      check(kids(c,'f').length<=1,'OOXML_DUPLICATE_FORMULA');
      let val=v;
      if(t==='s'){
        check(v!==null && /^\d+$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v)<shared.length,'OOXML_SHARED_STRING_INDEX_INVALID');
        val=shared[Number(v)];
      }else if(t==='inlineStr'){
        const ins=kids(c,'is');check(ins.length<=1,'OOXML_INLINE_STRING_INVALID');
        val=ins.length?concatTexts(ins[0]):'';
      }else check(['n','str','b','e'].includes(t),'OOXML_CELL_TYPE_UNSUPPORTED');
      check(val===null||val.length<=300,'OOXML_CELL_VALUE_TOO_LONG');
      cells.set(addr,{t,value:val,formula:f});
    }
  }
  return cells;
}
/** Generic one-sheet MVX XLSX decoder; returns the worksheet format expected
 * by the existing source classifier. Never executes formulas or external links.
 * No fixed month, source-row count, apartment count, or candidate set. */
export async function readRawExternalWaterWorksheet(input){
  const bytes=input instanceof ArrayBuffer?new Uint8Array(input):input;
  check(bytes instanceof Uint8Array,'OOXML_BYTES_REQUIRED');
  const dir=parseDirectory(bytes);
  // Do not fetch, follow, or evaluate any external workbook link.
  check([...dir.keys()].filter(x=>/^xl\/externalLinks\//.test(x)).length<=30, 'EXTERNAL_LINK_PART_LIMIT');
  const wb=parseXML(await readMember(bytes,dir,'xl/workbook.xml'),'workbook');
  const rels=parseXML(await readMember(bytes,dir,'xl/_rels/workbook.xml.rels'),'Relationships');
  const path=getSheetPath(wb,rels,dir);
  const shared=dir.has('xl/sharedStrings.xml')
    ? sharedTexts(parseXML(await readMember(bytes,dir,'xl/sharedStrings.xml'),'sst')) : [];
  const sheet=parseXML(await readMember(bytes,dir,path),'worksheet');
  const cells=parseCells(sheet,shared);
  const dim=kids(sheet,'dimension');
  check(dim.length===1 && /^[A-Z]{1,3}[1-9]\d{0,3}:[A-Z]{1,3}[1-9]\d{0,3}$/.test(dim[0].attrs.ref||''), 'OOXML_DIMENSION_INVALID');
  const result={'!ref':dim[0].attrs.ref};
  for(const [addr,c] of cells){
    const t=c.t==='n'?'n':c.t==='b'?'b':c.t==='e'?'e':'s';
    result[addr]={t,v:c.value};
    if(c.formula)result[addr].f='FORMULA_PRESENT';
  }
  return result;
}
