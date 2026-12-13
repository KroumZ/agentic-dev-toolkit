import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
const words=s=>[...new Set((s.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)||[]).filter(w=>!['the','and','for','with','from','dans','les','une','des','pour','sur','faire','implement','add','fix'].includes(w)))].slice(0,30);
const source=/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|cpp|c|h|sql|md|vue|svelte|rb|php|swift)$/i;
export function context(root,query,{limit=8}={}){
 const terms=words(query); if(!terms.length)return [];
 const names=execFileSync('git',['ls-files','-z'],{cwd:root,maxBuffer:16*1024*1024}).toString().split('\0').filter(Boolean);
 const result=[]; let bytes=0;
 for(const name of names.slice(0,30000)){
  if(!source.test(name)||/(?:^|\/)(?:node_modules|vendor|dist|build|\.adt|\.git|secrets?|credentials?)(?:\/|\.|$)/i.test(name)||/(?:\.env|\.min\.|lock\.|private.key)/i.test(name))continue;
  const full=path.resolve(root,name); if(!full.startsWith(path.resolve(root)+path.sep))continue;
  let st;try{st=fs.lstatSync(full);if(!st.isFile()||st.size>128000||bytes+st.size>32000000||!fs.realpathSync(full).startsWith(fs.realpathSync(root)+path.sep))continue;}catch{continue}
  bytes+=st.size;let data;try{data=fs.readFileSync(full,'utf8')}catch{continue}if(data.includes('\0'))continue;
  const lower=name.toLowerCase(),lines=data.split(/\r?\n/);let score=0;for(const term of terms)if(lower.includes(term))score+=12;
  const matches=[];for(let i=0;i<lines.length;i++){const l=lines[i].toLowerCase();const hits=terms.filter(t=>l.includes(t)).length;if(hits){score+=Math.min(hits,3);if(matches.length<4)matches.push(i+1)}}
  if(score)result.push({path:name,score,lines:matches});
 }
 return result.sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path)).slice(0,Math.max(1,Math.min(limit,20)));
}
export function route(query){const q=query.toLowerCase();if(/security|vulnerab|audit|sécurité/.test(q))return {method:'security-review',agent:'claude'};if(/test|regression|régression/.test(q))return {method:'test-first',agent:'codex'};if(/architect|design|migration/.test(q))return {method:'design-first',agent:'claude'};return {method:'targeted-implementation',agent:'codex'};}
export function hints(root,query){try{return context(root,query).map(x=>x.path+' (lines '+x.lines.join(', ')+')').join('\n').slice(0,2400)}catch{return ''}}
