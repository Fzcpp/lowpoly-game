import * as A from '/tmp/m912-review/image-resources.mjs';
import * as B from '/tmp/m912-review/images.mjs';
const eq=(n,a,b)=>console.log(`${n}: ${JSON.stringify(a)} expected=${JSON.stringify(b)} ${JSON.stringify(a)===JSON.stringify(b)?'OK':'**DIFF**'}`);
// object-position independent checks (content 200x100 concrete 100x50 free 100x50)
eq('pos right 10px bottom 5% (spec: x=100-10=90 y=50-2.5=47.5)', A.resolveObjectPositionOffsets('right 10px bottom 5%',200,100,100,50), {x:90,y:47.5});
eq('pos bottom 10% right 10% (x=100-10=90 y=50-5=45)', A.resolveObjectPositionOffsets('bottom 10% right 10%',200,100,100,50), {x:90,y:45});
eq('pos left 10px top 20px', A.resolveObjectPositionOffsets('left 10px top 20px',200,100,100,50), {x:10,y:20});
eq('pos "top left" swapped 2-kw (x=0 y=0)', A.resolveObjectPositionOffsets('top left',200,100,100,50), {x:0,y:0});
eq('pos single "bottom" (x centered 50,y=50)', A.resolveObjectPositionOffsets('bottom',200,100,100,50), {x:50,y:50});
eq('pos single "25%" (x=25,y centered 25)', A.resolveObjectPositionOffsets('25%',200,100,100,50), {x:25,y:25});
eq('pos "center 10px" 2val kw+len (x=50,y=10)', A.resolveObjectPositionOffsets('center 10px',200,100,100,50), {x:50,y:10});
eq('pos negative px "-10px 0px" (x=-10,y=0)', A.resolveObjectPositionOffsets('-10px 0px',200,100,100,50), {x:-10,y:0});
eq('pos "left right" invalid dup x -> centered', A.resolveObjectPositionOffsets('left right',200,100,100,50), {x:50,y:25});
eq('pos "10px right" invalid (len then x-kw) -> centered? spec invalid', A.resolveObjectPositionOffsets('10px right',200,100,100,50), {x:50,y:25});
eq('pos 150% overflow (x=150)', A.resolveObjectPositionOffsets('150% 50%',200,100,100,50), {x:150,y:25});
// fit math
const c=A.resolveObjectFitConcrete({fit:'cover',contentRect:{x:10,y:20,w:200,h:100},natural:{width:400,height:100},position:'50% 50%'});
eq('cover concrete', c.concreteRect, {x:-90,y:20,w:400,h:100}); eq('cover visible', c.visibleRect, {x:10,y:20,w:200,h:100}); eq('cover uv', c.uvFractions, [0.25,0,0.75,1]);
const cn=A.resolveObjectFitConcrete({fit:'contain',contentRect:{x:10,y:20,w:200,h:100},natural:{width:400,height:100},position:'50% 50%'});
eq('contain concrete', cn.concreteRect, {x:10,y:45,w:200,h:50});
const sd=A.resolveObjectFitConcrete({fit:'scale-down',contentRect:{x:0,y:0,w:200,h:100},natural:{width:50,height:50},position:'50% 50%'});
eq('scale-down small stays natural', sd.concreteRect, {x:75,y:25,w:50,h:50});
const unk=A.resolveObjectFitConcrete({fit:'bogus',contentRect:{x:0,y:0,w:200,h:100},natural:{width:50,height:50},position:'50% 50%'});
eq('unknown fit -> fill', unk.fit, 'fill');
// hostile sweep: never throw, all finite
const hostile=[null,undefined,42,'x',[],{}, {fit:'cover',contentRect:{x:NaN,y:Infinity,w:-1,h:NaN},natural:{width:NaN,height:Infinity}}, {fit:'none',contentRect:{x:0,y:0,w:100,h:100},natural:{width:1e308,height:1e308},position:'999999% -999999%'}, {fit:'cover',contentRect:{x:0,y:0,w:1e308,h:1e308},natural:{width:1,height:1},position:'50% 50%'}];
for(const h of hostile){ let o; try{o=A.resolveObjectFitConcrete(h);}catch(e){o='THREW '+e.message;} const fin=o&&o!=='THREW'&&[o.concreteRect,o.visibleRect,o.clipRect].every(r=>['x','y','w','h'].every(k=>Number.isFinite(r[k])))&&o.uvFractions.every(Number.isFinite); console.log(`hostile fit ${JSON.stringify(h)?.slice(0,60)} finite=${fin} ${o==='THREW'?o:''} broken=${o&&o.broken} uv=${o&&o.uvFractions}`); }
const t={}; Object.defineProperty(t,'contentRect',{get(){throw new Error('boom')}});
try{ const o=A.resolveObjectFitConcrete(t); console.log('throwing-getter contentRect -> broken='+o.broken+' concrete='+JSON.stringify(o.concreteRect)); }catch(e){ console.log('**THREW throwing-getter: '+e.message); }
try{ const o=A.resolveObjectPositionOffsets(Object.create(null,{x:{get(){throw new Error('boom')}}}),200,100,100,50); console.log('pos throwing getter -> '+JSON.stringify(o)); }catch(e){ console.log('**THREW pos: '+e.message); }
// boot hostile
for(const p of [null,42,'pixelated',{},Symbol('s'), {get imageRendering(){throw new Error('z')}}]){
  try{ const r=B.documentImageResource('a.png',{image:{},width:10,height:10},p); console.log(`boot pres=${String(p)} -> sampling=${r&&r.sampling} kw=${r&&r.imageRendering}`);}catch(e){ console.log(`**THREW boot pres: ${e.message}`);}
}
try{ const r=B.documentImageResource('a.png',{get width(){throw new Error('z')},height:10}); console.log('boot throwing entry ->',r);}catch(e){ console.log('**THREW boot entry: '+e.message); }
const throwPres={}; Object.defineProperty(throwPres,'imageRendering',{get(){throw new Error('z')}});
try{ const r=B.documentImageResource('a.png',{image:{},width:10,height:10},throwPres); console.log('boot throwing-pres ->',r&&r.sampling);}catch(e){ console.log('**THREW boot throwing-pres: '+e.message); }
// descriptor: explicit filter nearest + imageRendering pixelated? and invalid throws?
try{ const [d]=A.normalizeImageDescriptors([{src:'e.png',filter:'nearest',imageRendering:'smooth'}]); console.log('descriptor filter-nearest+smooth -> filter='+d.filter+' sampling='+d.sampling+' kw='+d.imageRendering);}catch(e){console.log('descriptor THREW '+e.message);}
try{ A.normalizeImageDescriptors([{src:'f.png',imageRendering:'bogus'}]); console.log('descriptor bogus: no throw');}catch(e){console.log('descriptor bogus throws OK: '+e.message.slice(0,80));}
// SVG
eq('svg % ignored', A.resolveSvgIntrinsicSize({width:'100%',height:'auto'}), {width:300,height:150,source:'default'});
eq('svg width27 viewBox ratio', A.resolveSvgIntrinsicSize({width:'27',viewBox:'0 0 54 27'}), {width:27,height:13.5,source:'viewBox-ratio'});
eq('svg 1e308 ratio overflow?', (()=>{const o=A.resolveSvgIntrinsicSize({width:1e308,viewBox:'0 0 1 2'}); return [Number.isFinite(o.width),Number.isFinite(o.height)];})(), [true,true]);
