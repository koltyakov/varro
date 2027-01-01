import { randomBytes } from 'node:crypto';
import copyIcon from 'iconoir/icons/copy.svg?raw';
import chevronIcon from 'iconoir/icons/nav-arrow-right.svg?raw';
import refreshIcon from 'iconoir/icons/refresh-double.svg?raw';
import wrapIcon from 'iconoir/icons/wrap-text.svg?raw';
import { CONTEXT_COLORS } from '../shared/context-inspector';

export function inspectorHtml() {
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
/* Match the chat webview's scrollbar and inset prompt thumb. */
:root{--thumb:var(--vscode-scrollbarSlider-hoverBackground,color-mix(in srgb,var(--vscode-editor-foreground) 35%,var(--vscode-editor-background)))}
:root:has(body:is(.vscode-high-contrast,.vscode-high-contrast-light)){--thumb:var(--vscode-editor-foreground)}
pre{--thumb:color-mix(in srgb,var(--vscode-editor-foreground) 10%,transparent)}
pre:hover{--thumb:color-mix(in srgb,var(--vscode-editor-foreground) 16%,transparent)}
html,body,pre{scrollbar-width:thin;scrollbar-color:var(--thumb) transparent}
@supports selector(::-webkit-scrollbar){
  html,body,pre{scrollbar-width:auto;scrollbar-color:auto}
  ::-webkit-scrollbar{width:10px;height:10px}
  ::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;background:var(--thumb);background-clip:padding-box}
  ::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}
  ::-webkit-scrollbar-button{display:none;width:0;height:0}
}
body{
  max-width:720px;margin:auto;padding:24px;
  color:var(--vscode-editor-foreground);
  font:var(--vscode-font-size)/1.5 var(--vscode-font-family);
  font-variant-numeric:tabular-nums;
  user-select:none;
  --surface:color-mix(in srgb,currentColor 3%,transparent);
  --rule:color-mix(in srgb,var(--vscode-panel-border) 55%,transparent);
}
button{background:none;border:none;color:var(--vscode-textLink-foreground);font:inherit;padding:0;cursor:pointer;text-align:left;user-select:none}
main>button:hover,button:hover .filename{text-decoration:underline}
button:focus-visible,summary:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:-1px}
.row,header,nav{display:flex;align-items:center;gap:8px;justify-content:space-between}
.session{min-width:0;flex:1}
h1,h2{font-size:1.08em;font-weight:600;margin:0}
h1{font-size:1.23em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav{flex:none;gap:2px;padding:3px;background:var(--surface);border:1px solid var(--rule);border-radius:6px}
nav button{color:var(--vscode-descriptionForeground);font-size:12px;padding:4px 12px;border-radius:3px;text-align:center}
nav button:hover{color:inherit}
nav [aria-pressed=true]{background:color-mix(in srgb,currentColor 11%,transparent);color:inherit}
#refresh{display:grid;place-items:center;width:26px;height:26px;border-radius:4px;color:var(--vscode-icon-foreground,inherit)}
#refresh svg,.preview-actions svg{display:block;width:16px;height:16px}
#refresh:hover{background:var(--vscode-toolbar-hoverBackground)}
#refresh:active{background:var(--vscode-toolbar-activeBackground)}
main,#status:not(:empty){margin-top:24px}
.muted,p,#status{font-size:12px;color:var(--vscode-descriptionForeground)}
p{margin:3px 0 12px}
.usage{align-items:baseline}
.usage h2{font-size:1.45em;line-height:1.25}
.usage .limit{font-size:var(--vscode-font-size);font-weight:400;color:var(--vscode-descriptionForeground)}
.usage strong{margin-left:8px;font-size:var(--vscode-font-size);color:var(--vscode-editor-foreground)}
.heading{margin:24px 0 12px;flex-wrap:wrap;align-items:baseline;gap:2px 8px}
main{--gap:10px;--indent:38px;--role:86px;--tokens:64px;--share:48px;--bar:minmax(0,1.35fr)}
details{border-top:1px solid var(--rule)}
summary,.items .row{
  display:grid;align-items:center;gap:var(--gap);padding:0 8px;
  grid-template-columns:14px minmax(0,1fr) var(--bar) var(--tokens) var(--share);
}
summary{cursor:pointer;min-height:32px;font-weight:400}
.usage,.items .name:not(button),.items .number,.preview>.row>.muted,pre.loaded{user-select:text}
summary svg{justify-self:center;width:14px;height:14px;color:var(--vscode-descriptionForeground)}
details[open]>summary svg{transform:rotate(90deg)}
details[open]>summary,summary:hover,.items .row:hover,.items .row:focus-within{background:var(--vscode-list-hoverBackground)}
.name{min-width:0;overflow-wrap:anywhere}
.item-count{display:none;margin-left:8px;white-space:nowrap;font-size:min(12px,.92em);color:var(--vscode-descriptionForeground)}
details[open]>summary .item-count{display:inline-block}
.number,.share{text-align:right}
.items{padding:4px 0;background:var(--surface);font-size:min(12px,.92em);font-weight:400}
.items .number{font-size:inherit}
.items .row{min-height:22px;align-items:baseline;align-content:center}
.items .name{grid-column:1/-3;padding-left:var(--indent)}
.items .number,.items .directory{color:var(--vscode-descriptionForeground)}
.items .file{display:flex;align-items:baseline;gap:8px;color:inherit}
.items button .filename{color:var(--vscode-textLink-foreground)}
.items .filename,.items .directory,.items .code{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.items .filename{flex-shrink:0;max-width:100%}
progress{display:block;width:100%;min-width:0;height:5px;appearance:none;border:none;border-radius:3px;overflow:hidden}
progress::-webkit-progress-bar{background:color-mix(in srgb,var(--vscode-editor-foreground) 10%,transparent)}
${CONTEXT_COLORS.map((color, i) => `.c${i}::-webkit-progress-value{background:${color}}`).join('')}
.meter{height:6px}
.meter::-webkit-progress-value{background:var(--vscode-progressBar-background)}
.track{position:relative;margin:10px 0 8px;color:var(--vscode-descriptionForeground)}
.tick{position:absolute;top:-2px;height:10px;width:2px;background:currentColor}
.warn{color:var(--vscode-editorWarning-foreground)}
.part summary{grid-template-columns:14px var(--role) minmax(0,1fr) var(--tokens)}
.role{overflow-wrap:anywhere;text-transform:capitalize}
.preview{background:var(--surface);overflow-wrap:anywhere}
.preview>.row{padding:5px 8px 5px 12px}
.preview-actions{display:flex;flex:none;gap:4px}
.preview-actions button{
  display:flex;align-items:center;gap:5px;padding:3px 7px;border-radius:3px;
  color:inherit;font-size:12px;white-space:nowrap;
}
.preview-actions button:disabled{color:var(--vscode-disabledForeground,var(--vscode-descriptionForeground));cursor:default}
.preview-actions button:enabled:hover{background:var(--vscode-toolbar-hoverBackground);color:inherit}
.preview-actions [aria-pressed=true]{background:var(--vscode-inputOption-activeBackground,var(--vscode-button-secondaryBackground));color:var(--vscode-inputOption-activeForeground,inherit)}
pre:empty{display:none}
pre{
  margin:0;padding:8px 12px;border-top:1px solid var(--rule);
  white-space:pre;max-height:45vh;overflow:auto;
  font:min(11px,.85em)/1.5 var(--vscode-editor-font-family);
}
pre.wrap{white-space:pre-wrap}
main>button{display:block;margin-top:12px}
@media(max-width:600px){
  body{padding:16px}
  header{flex-wrap:wrap}
  nav{order:1;width:100%;box-sizing:border-box}
  nav button{flex:1}
  main{margin-top:16px;--gap:6px;--share:42px;--tokens:56px;--role:68px;--indent:28px;--bar:20vw}
  summary,.items .row{padding:0 4px}
  .heading{margin:18px 0 10px}
  .preview>.row{padding:4px 6px 4px 10px}
  .preview-actions button{padding:4px}
  pre{padding:8px 10px}
}
@media(max-width:380px){
  body{padding:12px}
  .usage h2{font-size:1.23em}
  summary,.items .row{grid-template-columns:16px minmax(0,1fr) var(--tokens) var(--share)}
  summary progress{display:none}
}
</style></head><body>
<header>
  <div class="session"><h1 id="title">Context inspector</h1><div id="scope" class="muted"></div></div>
  <nav><button id="breakdown" aria-pressed="true">Breakdown</button><button id="parts" aria-pressed="false">Prompt parts</button></nav>
  <button type="button" id="refresh" aria-label="Refresh" title="Refresh">${refreshIcon}</button>
</header>
<template id="chevron">${chevronIcon}</template>
<template id="preview-actions">
  <div class="preview-actions">
    <button type="button" aria-pressed="false" title="Wrap long lines">
      ${wrapIcon}
      Wrap
    </button>
    <button type="button" title="Copy full text">
      ${copyIcon}
      <span aria-live="polite">Copy</span>
    </button>
  </div>
</template>
<div role="status" id="status"></div><main></main>
<script nonce="${nonce}">
const api=acquireVsCodeApi(),main=document.querySelector('main'),statusLine=document.querySelector('#status');
const breakdown=document.querySelector('#breakdown'),parts=document.querySelector('#parts');
const chevron=document.querySelector('#chevron').content;
let usage,loadingIndex,showParts=false,staleBreakdown=false;
const pendingPreviews=new Map();
function node(tag,text,style){
  const el=document.createElement(tag);
  if(text!=null)el.textContent=text;
  if(style)el.className=style;
  return el;
}
function row(...children){const el=node('div',null,'row');el.append(...children);return el}
function num(n){return n.toLocaleString()}
function meter(n,max,style){const bar=node('progress',null,style);bar.max=Math.max(1,max);bar.value=n;return bar}
function request(action,index){api.postMessage({action,index})}
// The host cancels the previous read on each request. Queue rapid expansions.
function loadNextPreview(){
  if(loadingIndex!==undefined||!pendingPreviews.size)return;
  loadingIndex=pendingPreviews.keys().next().value;
  request('reveal',loadingIndex);
}
function clearView(){
  pendingPreviews.clear();loadingIndex=undefined;main.replaceChildren();
}
function refresh(){clearView();statusLine.textContent='Loading context…';request('refresh')}
function tab(raw){
  showParts=raw;clearView();
  breakdown.setAttribute('aria-pressed',String(!raw));parts.setAttribute('aria-pressed',String(raw));
  if(!usage)return;
  document.querySelector('#scope').textContent=raw?'Current prompt':usage.data.measured?'Last measured model request':'Estimated context';
  statusLine.textContent='';
  if(raw){statusLine.textContent='Loading prompt order…';request('parts');return}
  if(staleBreakdown){refresh();return}
  const {data,links}=usage,used=data.measured||data.estimatedTotal,limit=data.limit;
  const trigger=data.compactionTrigger,warn=trigger&&used>=0.9*trigger;
  const total=node('h2',num(used)),source=node('span',data.measured?'Measured':'Estimated','muted');
  total.append(node('span',(limit?' / '+num(limit):'')+' tokens','limit'));
  if(limit)source.append(node('strong',Math.round(100*used/limit)+'%'));
  const usageRow=row(total,source);
  usageRow.classList.add('usage');main.append(usageRow);
  if(limit){
    const track=node('div',null,warn?'track warn':'track');track.append(meter(used,limit,'meter'));
    if(trigger){
      const tick=node('span',null,'tick');tick.style.left=Math.min(100,100*trigger/limit)+'%';track.append(tick);
    }
    main.append(track);
  }
  if(trigger)main.append(row(node('span','Auto-compact at '+num(trigger),warn?'muted warn':'muted'),node('span',data.reserve?num(data.reserve)+' reserved':num(Math.max(0,trigger-used))+' left','muted')));
  if(!data.buckets.length){main.append(node('p','No context recorded yet.'));return}
  const delta=data.estimatedTotal-used;
  const comparison=delta?' · '+num(Math.abs(delta))+(delta>0?' more':' fewer')+' than measured':'';
  const heading=row(node('h2','Estimated breakdown'),node('span',num(data.estimatedTotal)+' tokens'+comparison,'muted'));
  heading.classList.add('heading');main.append(heading);
  for(const [i,b] of data.buckets.entries()){
    const details=node('details'),summary=node('summary'),items=node('div',null,'items');
    const file=b.id==='files',code=b.id==='shell'||b.id==='codemode';
    details.open=i===0&&b.items.length>0;
    const bar=meter(b.tokens,data.estimatedTotal,'c'+i%${CONTEXT_COLORS.length});
    const label=node('span',b.label,'name');
    if(b.count>b.items.length&&b.items.length)label.append(node('span','Top '+num(b.items.length)+' of '+num(b.count),'item-count'));
    summary.append(chevron.cloneNode(true),label,bar,node('span',num(b.tokens),'number'),node('span',(100*b.tokens/Math.max(data.estimatedTotal,1)).toFixed(1)+'%','muted share'));
    for(const [index,item] of b.items.entries()){
      const link=file&&links[index],label=node(link?'button':'span',null,'name');
      const text=item.label||'Untitled';
      if(file||code){label.classList.add(file?'file':'code');label.title=text}
      const split=file?Math.max(text.lastIndexOf('/'),text.lastIndexOf('\\\\')):-1;
      if(split>=0&&split<text.length-1){
        label.append(node('span',text.slice(split+1),'filename'),node('span',text.slice(0,split+1),'directory'));
      }else if(file)label.append(node('span',text,'filename'));
      else label.textContent=text;
      if(link){
        label.setAttribute('aria-label',text);
        label.onclick=()=>request('file',index);
      }
      items.append(row(label,node('span',num(item.tokens),'number')));
    }
    details.append(summary,items);main.append(details);
  }
}
async function copyText(text){
  try{
    await navigator.clipboard.writeText(text);
  }catch{
    // Copy the source rather than a DOM selection, which can lose the final newline.
    function write(event){
      event.clipboardData.setData('text/plain',text);
      event.preventDefault();
    }
    document.addEventListener('copy',write);
    try{
      if(!document.execCommand('copy'))throw new Error('Copy failed');
    }finally{
      document.removeEventListener('copy',write);
    }
  }
}
function previewActions(toolbar,pre){
  const actions=document.querySelector('#preview-actions').content.cloneNode(true);
  const [wrap,copy]=actions.querySelectorAll('button'),label=copy.querySelector('span');
  wrap.disabled=copy.disabled=true;
  toolbar.append(actions);
  wrap.onclick=()=>wrap.setAttribute('aria-pressed',String(pre.classList.toggle('wrap')));
  let reset;
  copy.onclick=async()=>{
    try{
      await copyText(pre.textContent);
      label.textContent='Copied';
    }catch{
      label.textContent='Copy failed';
    }
    clearTimeout(reset);
    reset=setTimeout(()=>{label.textContent='Copy'},1500);
  };
  return ()=>{wrap.disabled=copy.disabled=false};
}
function renderParts(data){
  main.replaceChildren(row(node('h2','Prompt order'),node('span',data.parts.length+' parts · '+data.source+' source','muted')),node('p','Token counts are estimates. Message text stays hidden.'));
  let next=0;
  const more=node('button');
  function page(){
    more.remove();
    const end=Math.min(data.parts.length,next+(next?40:6));
    for(;next<end;next++){
      const part=data.parts[next],details=node('details',null,'part'),summary=node('summary'),box=node('div',null,'preview');
      summary.append(chevron.cloneNode(true),node('span',String(next+1).padStart(2,'0')+' '+part.role,'muted role'),node('span',part.title,'name'),node('span',num(part.tokens),'number'));
      const wire=node('div',part.wire,'muted'),toolbar=row(wire);
      box.append(toolbar);
      if(part.canReveal){
        const pre=node('pre');
        box.append(pre);
        details.ontoggle=()=>{
          if(!details.isConnected)return;
          if(!details.open){
            pendingPreviews.delete(part.index);toolbar.replaceChildren(wire);
            pre.textContent='';pre.classList.remove('wrap','loaded');return;
          }
          pre.textContent='Loading…';
          const enableActions=previewActions(toolbar,pre);
          pendingPreviews.set(part.index,data=>{
            if(data.type==='error'){pre.textContent=data.message;return}
            const text=typeof data.text==='string'?data.text:data.text&&new TextDecoder('utf-8',{ignoreBOM:true}).decode(data.text);
            pre.textContent=text||'No preview available.';
            if(text){pre.classList.add('loaded');enableActions()}
          });
          loadNextPreview();
        };
      }
      details.append(summary,box);main.append(details);
    }
    if(next<data.parts.length){more.textContent='Show '+Math.min(40,data.parts.length-next)+' more parts';main.append(more)}
  }
  more.onclick=page;page();
}
window.addEventListener('message',({data})=>{
  if(data.type==='changed'){
    // Keep open previews and their selection intact while the chat is running.
    if(showParts&&main.querySelector('details[open]'))staleBreakdown=true;
    else refresh();
    return;
  }
  statusLine.textContent='';
  if(data.type==='usage'){
    usage=data;staleBreakdown=false;
    const heading=document.querySelector('#title');
    heading.textContent=data.title||'Context inspector';heading.title=heading.textContent;
    tab(showParts);
  }
  if(data.type==='parts'&&usage){
    staleBreakdown=data.throughSeq>usage.data.throughSeq;
    if(showParts)renderParts(data);
    else if(staleBreakdown)refresh();
  }
  if(data.type==='text'&&usage&&data.throughSeq>usage.data.throughSeq)staleBreakdown=true;
  if(loadingIndex!==undefined&&(data.type==='error'||(data.type==='text'&&data.index===loadingIndex))){
    pendingPreviews.get(loadingIndex)?.(data);
    pendingPreviews.delete(loadingIndex);loadingIndex=undefined;loadNextPreview();
  }else if(data.type==='error')statusLine.textContent=data.message;
});
document.querySelector('#refresh').onclick=refresh;
breakdown.onclick=()=>tab(false);parts.onclick=()=>tab(true);refresh();
</script></body></html>`;
}
