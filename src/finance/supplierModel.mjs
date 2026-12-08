export const seed = [ ['s1','Rīgas siltums','heat'],['s2','Rīgas ūdens','water'],['s3','ELEKTRUM','electric'],['s4','Lautus','waste'],['s5','Koblenz Drošība','security'],['s6','BITE','telecom'] ].map(([id,name,category])=>({id,name,category,registration:'',contract:''}));
export const categories=['heat','water','electric','waste','security','telecom','other'];
const norm=s=>s.trim().toLocaleLowerCase();
export function supplierError(d,items){if(!d.name.trim()||!categories.includes(d.category))return 'required';if(items.some(x=>x.id!==d.id&&(norm(x.name)===norm(d.name)||(d.registration.trim()&&norm(x.registration)===norm(d.registration)))))return 'duplicate';return null;}
export function cents(s){if(typeof s!=='string'||!/^\d{1,8}(?:[.,]\d{1,2})?$/.test(s.trim()))return null;const [a,b='']=s.trim().replace(',','.').split('.');return Number(a)*100+Number(b.padEnd(2,'0'));}
export function invoiceError(d,items){if(!d.supplierId||!d.number.trim()||!/^\d{4}-(0[1-9]|1[0-2])$/.test(d.period))return 'required';if(cents(d.net)===null||cents(d.vat)===null)return 'amountError';if(items.some(x=>x.supplierId===d.supplierId&&norm(x.number)===norm(d.number)))return 'duplicate';return null;}
export function summary(items,period){return items.filter(x=>x.period===period).reduce((a,x)=>({count:a.count+1,net:a.net+cents(x.net),vat:a.vat+cents(x.vat)}),{count:0,net:0,vat:0});}
