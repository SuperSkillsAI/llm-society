#!/usr/bin/env node
// Draws study/results/cost-model/cost-chart.html from the output of cost-model.mjs: the price of each round, and the total so far.
// One self-contained page: hover for the numbers, a table view, light and dark. Usage: node study/tools/cost-chart.mjs
import fs from 'node:fs';
import path from 'node:path';
import { STUDY } from '../lib/basics.js';

const dir = path.join(STUDY, 'results', 'cost-model');
const { series } = JSON.parse(fs.readFileSync(path.join(dir, 'series.json'), 'utf8'));
// what is drawn: [data key, line name, entity (colour), dashed?]
const LINES = [
  ['standard_warm', 'Standard prices, never interrupted', 'standard', false, 'Standard'],
  ['standard', 'Standard prices, interrupted as often as run 1', 'standard', true, 'Standard, interrupted'],
  ['flex_warm', 'OpenAI flex + Claude standard, never interrupted', 'flex', false, 'OpenAI flex'],
  ['flex1h', 'OpenAI flex + Claude 1-hour cache, interrupted as often as run 1', 'flex', true, 'OpenAI flex, interrupted'],
  ['half_warm', 'Everything half price (Claude by batch, unproven), never interrupted', 'half', false, 'Half price, unproven'],
];
const data = { rounds: series.map((r) => r.round), lines: LINES.map(([key, name, entity, dashed, short]) => ({ key, name, short, entity, dashed, values: series.map((r) => r[key]) })) };

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cost per round</title>
<style>
:root{color-scheme:light;--bg:#fcfcfb;--ink:#0b0b0b;--ink2:#52514e;--muted:#8a8984;--line:#e4e3de;--c-standard:#2a78d6;--c-flex:#eb6834;--c-half:#1baf7a}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])){color-scheme:dark;--bg:#1a1a19;--ink:#f0efec;--ink2:#c3c2b7;--muted:#8d8c85;--line:#34332f;--c-standard:#3987e5;--c-flex:#d95926;--c-half:#199e70}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#1a1a19;--ink:#f0efec;--ink2:#c3c2b7;--muted:#8d8c85;--line:#34332f;--c-standard:#3987e5;--c-flex:#d95926;--c-half:#199e70}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:24px 16px 56px}h1{font-size:1.35rem;margin:0 0 4px}h2{font-size:1.05rem;margin:30px 0 2px}p{margin:4px 0;color:var(--ink2)}
.legend{display:grid;gap:6px;margin:14px 0 4px}.legend div{display:flex;align-items:center;gap:10px;font-size:.88rem}.legend svg{flex:none;width:34px;height:10px}.legend b{margin-left:auto;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums}
.chart{position:relative}svg.plot{width:100%;height:auto;display:block;touch-action:pan-y}.grid{stroke:var(--line);stroke-width:1}.tick{fill:var(--muted);font-size:11px}.end{font-size:11.5px;font-variant-numeric:tabular-nums;fill:var(--ink)}
.line{fill:none;stroke-width:2;stroke-linejoin:round}.dash{stroke-dasharray:6 4}.cross{stroke:var(--muted);stroke-width:1}.dot{stroke:var(--bg);stroke-width:2}
.tip{position:absolute;pointer-events:none;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:.8rem;box-shadow:0 2px 10px rgba(0,0,0,.12);min-width:230px;display:none}.tip div{display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums}.tip .h{font-weight:600;margin-bottom:3px}
details{margin-top:28px}summary{cursor:pointer;color:var(--ink2)}table{border-collapse:collapse;width:100%;font-size:.82rem;margin-top:8px;font-variant-numeric:tabular-nums}th,td{padding:5px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}th:first-child,td:first-child{text-align:left;white-space:normal}.scroll{overflow-x:auto}
.note{font-size:.84rem;color:var(--ink2);margin-top:22px}
</style></head><body><main>
<h1>What the study costs, round by round</h1>
<p>All eight agents together, in dollars. Built from run 1's real token counts and OpenRouter's live prices, and checked against what run 1 actually paid. Every agent re-sends its whole memory each round, so a round costs more than the one before.</p>
<div class="legend" id="legend"></div>
<h2>Price of each round</h2><p>Dollars for one round, all eight agents.</p>
<div class="chart" id="c1"></div>
<h2>Total spent so far</h2><p>Add up every round to that point. Read the bottom edge of 500 or 1,000 for the cost of a run that long.</p>
<div class="chart" id="c2"></div>
<details><summary>Table view</summary><div class="scroll" id="table"></div></details>
<p class="note">Solid line: nothing ever interrupts the run. Dashed line: interrupted as often as run 1 (an outage, pause or restart longer than the cache lasts, once every 17 rounds: far more than a calm run should see). Each interruption makes every agent pay again for its whole memory, which is why the dashed lines pull away as the run goes on. One interruption at round 500 costs about $6 to $9. The Claude half-price line is a guess: OpenRouter sells that price only through an asynchronous batch service that may take up to 24 hours per request, and its docs do not say caching works there.</p>
</main>
<script>
const D=${JSON.stringify(data)};
const $=(id)=>document.getElementById(id), NS='http://www.w3.org/2000/svg';
const css=(v)=>getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const colour=(e)=>'var(--c-'+e+')', usd=(v,d=2)=>'$'+v.toFixed(d), N=D.rounds.length;
const cum=D.lines.map((l)=>{let s=0;return l.values.map((v)=>(s+=v))});
const legend=$('legend');
D.lines.forEach((l,i)=>{const row=document.createElement('div');row.innerHTML='<svg viewBox="0 0 34 10"><line x1="0" y1="5" x2="34" y2="5" stroke="'+colour(l.entity)+'" stroke-width="3" '+(l.dashed?'stroke-dasharray="7 4"':'')+' stroke-linecap="round"/></svg><span>'+l.name+'</span><b>'+usd(cum[i][499],0)+' for 500 rounds, '+usd(cum[i][999],0)+' for 1,000</b>';legend.appendChild(row)});
function el(tag,attrs,parent){const e=document.createElementNS(NS,tag);for(const k in attrs)e.setAttribute(k,attrs[k]);parent&&parent.appendChild(e);return e}
function draw(host,series,{fmt,yTicks}){
  const W=940,H=330,L=58,R=118,T=12,B=34, ymax=Math.max(...series.flat())*1.04, x=(i)=>L+(i/(N-1))*(W-L-R), y=(v)=>H-B-(v/ymax)*(H-T-B);
  const svg=el('svg',{viewBox:'0 0 '+W+' '+H,class:'plot',role:'img','aria-label':host.id==='c1'?'Price of each round':'Total spent so far'},null);
  const step=yTicks(ymax);
  for(let v=0;v<=ymax;v+=step){el('line',{x1:L,x2:W-R,y1:y(v),y2:y(v),class:'grid'},svg);const t=el('text',{x:L-8,y:y(v)+4,class:'tick','text-anchor':'end'},svg);t.textContent=fmt(v)}
  for(const r of [1,100,250,500,750,1000]){const t=el('text',{x:x(r-1),y:H-12,class:'tick','text-anchor':'middle'},svg);t.textContent=r}
  const t0=el('text',{x:(L+W-R)/2,y:H-0.5,class:'tick','text-anchor':'middle'},svg);t0.textContent='round';
  D.lines.forEach((l,i)=>{const d=series[i].map((v,k)=>(k?'L':'M')+x(k).toFixed(1)+','+y(v).toFixed(1)).join(' ');el('path',{d,class:'line'+(l.dashed?' dash':''),stroke:colour(l.entity)},svg)});
  // end values, spread so they do not overlap
  const ends=D.lines.map((l,i)=>({i,y:y(series[i][N-1]),v:series[i][N-1]})).sort((a,b)=>a.y-b.y);
  for(let k=1;k<ends.length;k++) if(ends[k].y-ends[k-1].y<14) ends[k].y=ends[k-1].y+14;
  ends.forEach((e)=>{const t=el('text',{x:W-R+8,y:e.y+4,class:'end'},svg);t.textContent=fmt(e.v);t.style.fill=colour(D.lines[e.i].entity);t.style.fontWeight=600;t.setAttribute('paint-order','stroke');t.style.stroke='var(--bg)';t.style.strokeWidth='3px'});
  // hover
  const cross=el('line',{y1:T,y2:H-B,class:'cross',visibility:'hidden'},svg);const dots=D.lines.map((l)=>el('circle',{r:4.5,class:'dot',fill:colour(l.entity),visibility:'hidden'},svg));
  const tip=document.createElement('div');tip.className='tip';host.appendChild(svg);host.appendChild(tip);
  function move(ev){const b=svg.getBoundingClientRect(),px=(ev.clientX-b.left)*(W/b.width),i=Math.max(0,Math.min(N-1,Math.round(((px-L)/(W-L-R))*(N-1))));
    cross.setAttribute('x1',x(i));cross.setAttribute('x2',x(i));cross.setAttribute('visibility','visible');
    dots.forEach((d,k)=>{d.setAttribute('cx',x(i));d.setAttribute('cy',y(series[k][i]));d.setAttribute('visibility','visible')});
    tip.innerHTML='<div class="h">Round '+D.rounds[i].toLocaleString('en-US')+'</div>'+D.lines.map((l,k)=>'<div><span style="color:'+colour(l.entity)+'">'+(l.dashed?'- - ':'—— ')+'</span><span style="flex:1;margin-left:6px;color:var(--ink2)">'+l.short+'</span><b>'+fmt(series[k][i])+'</b></div>').join('');
    tip.style.display='block';const left=(x(i)/W)*b.width+14;tip.style.left=(left+250>b.width?left-264-28:left)+'px';tip.style.top='8px'}
  const out=()=>{cross.setAttribute('visibility','hidden');dots.forEach((d)=>d.setAttribute('visibility','hidden'));tip.style.display='none'};
  svg.addEventListener('pointermove',move);svg.addEventListener('pointerleave',out);
}
draw($('c1'),D.lines.map((l)=>l.values),{fmt:(v)=>'$'+v.toFixed(2),yTicks:(m)=>m>1.2?0.25:0.2});
draw($('c2'),cum,{fmt:(v)=>'$'+Math.round(v).toLocaleString('en-US'),yTicks:(m)=>m>600?100:50});
const marks=[100,250,500,750,1000];
$('table').innerHTML='<table><thead><tr><th>Setup</th>'+marks.map((r)=>'<th>round '+r+'<br>price</th>').join('')+marks.filter((r)=>r!==250&&r!==750).map((r)=>'<th>'+r+' rounds<br>total</th>').join('')+'</tr></thead><tbody>'+D.lines.map((l,i)=>'<tr><td>'+l.name+'</td>'+marks.map((r)=>'<td>'+usd(l.values[r-1])+'</td>').join('')+marks.filter((r)=>r!==250&&r!==750).map((r)=>'<td>'+usd(cum[i][r-1],0)+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
</script></body></html>`;
fs.writeFileSync(path.join(dir, 'cost-chart.html'), html);
console.log(`written ${path.join(dir, 'cost-chart.html')}`);
