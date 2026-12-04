/** Strict bounded XML subset for OOXML in Cloudflare Workers.
 * No DOMParser, DTD, external entities, eval, or XML network resolution.
 * Namespace-aware, well-formed element/attribute/text representation.
 * Rejects unsupported constructs rather than guessing worksheet values.
 */
const fail = code => {const e=new Error(code);e.code=code;throw e;};
const NAME=/^[A-Za-z_][A-Za-z0-9._:-]*$/;
const MIN_TEXT=0;
function entities(s){
  const replaced=s.replace(/&([^;]{1,14});/g,(_whole,name)=>{
    const fixed={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
    if(Object.hasOwn(fixed,name))return fixed[name];
    if(/^#x[0-9a-fA-F]+$/.test(name)||/^#[0-9]+$/.test(name)){
      const n=name[1]==='x'?parseInt(name.slice(2),16):parseInt(name.slice(1),10);
      if(n<32&&n!==9&&n!==10&&n!==13||n>0x10ffff||n>=0xd800&&n<=0xdfff||!Number.isInteger(n))fail('INVALID_XML_ENTITY');
      return String.fromCodePoint(n);
    }
    fail('UNSUPPORTED_XML_ENTITY');
  });
  if(replaced.includes('&') && /&(?:#|[A-Za-z_])/.test(replaced)) {
    // Literal ampersands created by &amp; are allowed; original unescaped ones are not.
    if(/&(?!amp;|lt;|gt;|quot;|apos;|#(?:\d+|x[\da-fA-F]+);)/.test(s))fail('INVALID_XML_AMPERSAND');
  }
  return replaced;
}
class Node {
  constructor(raw,attrs,parent){
    this.raw=raw;this.attrs=attrs;this.parent=parent;this.children=[];this.texts=[];
    this.prefix=raw.includes(':')?raw.split(':')[0]:'';
    this.local=raw.includes(':')?raw.split(':').slice(1).join(':'):raw;
    this.nsmap=Object.assign(Object.create(null),parent?.nsmap??{});
    for(const [a,v] of Object.entries(attrs)) {
      if(a==='xmlns')this.nsmap['']=v;
      if(a.startsWith('xmlns:'))this.nsmap[a.slice(6)]=v;
    }
    if(this.prefix&&!(this.prefix in this.nsmap))fail('UNDECLARED_XML_PREFIX');
    this.namespace=this.nsmap[this.prefix]??'';
  }
  getAttribute(k){return this.attrs[k]??null;}
  getAttributeNS(uri,local){
    for(const [k,v] of Object.entries(this.attrs)){
      if(k==='xmlns'||k.startsWith('xmlns:'))continue;
      const i=k.indexOf(':');
      const prefix=i<0?'':k.slice(0,i),loc=i<0?k:k.slice(i+1);
      const attrUri=prefix?(this.nsmap[prefix]??''):'';
      if(loc===local && attrUri===uri)return v;
    }
    return null;
  }
  getElementsByTagNameNS(ns,local){
    const result=[];
    const walk=node=>{for(const child of node.children){if((ns==='*'||child.namespace===ns)&&child.local===local)result.push(child);walk(child);}};
    walk(this);result.item=i=>result[i]??null;return result;
  }
  getElementsByTagName(local){
    const result=[];const walk=node=>{for(const child of node.children){if(child.raw===local)result.push(child);walk(child);}};
    walk(this);result.item=i=>result[i]??null;return result;
  }
  get textContent(){
    // Need correct order for rich text runs; read children in parse order.
    if(this.order)return this.order.map(x=>typeof x==='string'?x:x.textContent).join('');
    return '';
  }
}
const parseTag=source=>{
  const m=/^([A-Za-z_][\w.:-]*)(?=\s|$)/.exec(source);
  if(!m||!NAME.test(m[1]))fail('INVALID_XML_TAG');
  const tag=m[1],attrs=Object.create(null);let rest=source.slice(m[0].length);
  while(rest.trim()){
    const a=/^\s+([A-Za-z_][\w.:-]*)\s*=\s*("[^"]*"|'[^']*')/.exec(rest);
    if(!a||!NAME.test(a[1])||Object.hasOwn(attrs,a[1]))fail('INVALID_XML_ATTRIBUTE');
    attrs[a[1]]=entities(a[2].slice(1,-1));rest=rest.slice(a[0].length);
  }
  return {tag,attrs};
};
export function parseStrictXml(text,{maxBytes=20_000_000,maxNodes=85000,maxDepth=24}={}){
  if(typeof text!=='string'||text.length>maxBytes||text.length<MIN_TEXT||/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(text))fail('UNSAFE_XML_DECLARATION');
  let pos=0,root=null,stack=[],nodes=0;const len=text.length;
  while(pos<len){
    if(text[pos]!=='<'){
      let end=text.indexOf('<',pos);if(end<0)end=len;
      const value=entities(text.slice(pos,end));
      if(stack.length){const node=stack.at(-1);node.order.push(value);} else if(value.trim())fail('XML_TEXT_OUTSIDE_ROOT');
      pos=end;continue;
    }
    if(text.startsWith('<?xml',pos)){
      if(root||stack.length||pos>10)fail('UNEXPECTED_XML_DECLARATION');
      const end=text.indexOf('?>',pos+5);if(end<0||end-pos>300)fail('INVALID_XML_DECLARATION');
      pos=end+2;continue;
    }
    if(text.startsWith('<!--',pos)){
      const end=text.indexOf('-->',pos+4);if(end<0||end-pos>2048)fail('UNSUPPORTED_XML_COMMENT');
      pos=end+3;continue;
    }
    const start=pos+1;let i=start,quote='';
    for(;i<len;i++){
      const c=text[i];if(quote){if(c===quote)quote='';}
      else if(c==='"'||c==="'")quote=c;
      else if(c==='>')break;
    }
    if(i===len||quote)fail('INVALID_XML_TAG');
    const inner=text.slice(start,i).trim();pos=i+1;
    if(inner.startsWith('?')||inner.startsWith('!'))fail('UNSUPPORTED_XML_MARKUP');
    if(inner[0]==='/'){
      const name=inner.slice(1).trim();if(!NAME.test(name)||!stack.length||stack.at(-1).raw!==name)fail('XML_TAG_MISMATCH');
      stack.pop();continue;
    }
    const self=inner.endsWith('/');const raw=self?inner.slice(0,-1).trim():inner;
    const {tag,attrs}=parseTag(raw);if(++nodes>maxNodes||stack.length>=maxDepth)fail('XML_NODE_OR_DEPTH_LIMIT');
    const node=new Node(tag,attrs,stack.at(-1));node.order=[];
    if(stack.length){stack.at(-1).children.push(node);stack.at(-1).order.push(node);}else if(root)fail('MULTIPLE_XML_ROOTS');else root=node;
    if(!self)stack.push(node);
  }
  if(stack.length||!root)fail('XML_UNCLOSED_OR_EMPTY');
  // Match the native DOM API shape used by the existing narrow OOXML decoder.
  return {getElementsByTagNameNS:(ns,local)=>{
    const out=[];if((ns==='*'||root.namespace===ns)&&root.local===local)out.push(root);
    out.push(...root.getElementsByTagNameNS(ns,local));out.item=i=>out[i]??null;return out;
  },getElementsByTagName:local=>{
    const out=root.raw===local?[root]:[];out.push(...root.getElementsByTagName(local));out.item=i=>out[i]??null;return out;
  }};
}
