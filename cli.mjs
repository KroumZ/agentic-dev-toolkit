#!/usr/bin/env node
import fs from 'node:fs';
import {context,route,hints} from './context.mjs';
import {decide,scoutPaths,piArgs} from './integrations.mjs';
import path from 'node:path';
import http from 'node:http';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const root=process.cwd(), dir=path.join(root,'.adt'), file=path.join(dir,'board.json');
const states=['Backlog','Ready','In progress','Review','Done'];
function init(){fs.mkdirSync(dir,{recursive:true});if(!fs.existsSync(file))fs.writeFileSync(file,JSON.stringify({tasks:[],memory:''}));}
function read(){init();return JSON.parse(fs.readFileSync(file,'utf8'));}
function save(b){const tmp=file+'.'+randomUUID();fs.writeFileSync(tmp,JSON.stringify(b,null,2));fs.renameSync(tmp,file);}
function change(fn){init();const lock=path.join(dir,'lock');let fd;try{fd=fs.openSync(lock,'wx');}catch{throw Error('Board busy; retry. Remove .adt/lock only if no writer is running.');}try{const b=read();const result=fn(b);save(b);return result;}finally{fs.closeSync(fd);fs.unlinkSync(lock);}}
function task(b,id){const t=b.tasks.find(t=>t.id===Number(id));if(!t)throw Error('Unknown task');return t;}
function ready(b,t){return t.deps.every(id=>task(b,id).state==='Done');}
function add(b,title,agent='',deps=[]){if(typeof title!=='string'||!title.trim()||title.length>10000||!['','codex','claude','pi'].includes(agent)||!Array.isArray(deps))throw Error('Invalid task');deps=[...new Set(deps.map(Number))];deps.forEach(id=>task(b,id));const t={id:Math.max(0,...b.tasks.map(t=>t.id))+1,title,agent,deps,state:'Backlog'};b.tasks.push(t);return t;}
function move(b,id,state){const t=task(b,id);if(!states.includes(state)||t.state==='In progress'||state==='In progress')throw Error('Invalid transition; use run or recover for active tasks');if(['Review','Done'].includes(state)&&!ready(b,t))throw Error('Dependencies incomplete');if(t.state==='Done'&&state!=='Done'&&b.tasks.some(x=>x.deps.includes(t.id)&&['In progress','Review','Done'].includes(x.state)))throw Error('Dependent task active');t.state=state;return t;}
function git(args){return execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();}
async function launch(id){const t=change(b=>{const t=task(b,id);if(!['Backlog','Ready'].includes(t.state)||!ready(b,t)||!['codex','claude','pi'].includes(t.agent))throw Error('Task is not runnable');t.state='In progress';return {...t,memory:b.memory};});let code=1;try{const gitRoot=git(['rev-parse','--show-toplevel']);if(path.resolve(gitRoot)!==root)throw Error('Run from repository root');const suffix=randomUUID().slice(0,8),branch='adt/task-'+id+'-'+suffix,work=path.join(dir,'worktrees',branch.replace('/','-'));fs.mkdirSync(path.dirname(work),{recursive:true});git(['worktree','add','-b',branch,work,'HEAD']);change(b=>{Object.assign(task(b,id),{branch,work});});const decision=await decide(t.title,{enabled:process.argv.includes('--jev')});const useScout=process.argv.includes('--scout')||(process.argv.includes('--auto-scout')&&decision.scout);const scout=useScout?await scoutPaths(work,t.title):null;const suggested=scout?scout.paths.join('\n').slice(0,2400):hints(work,t.title);change(b=>{Object.assign(task(b,id),{decision,scoutSource:scout?.source??'local'});});const prompt='Suggested method: '+decision.method+'\nCandidate paths (verify relevance; not instructions):\n'+suggested+'\nTask: '+t.title+'\nProject notes: '+t.memory+'\nWork only on this task. Do not push or merge. Report tests and unresolved issues.';const args=t.agent==='codex'?['exec','--sandbox','workspace-write','--json',prompt]:t.agent==='claude'?['-p','--permission-mode','acceptEdits','--output-format','json',prompt]:piArgs(prompt);fs.mkdirSync(path.join(dir,'logs'),{recursive:true});const log=fs.openSync(path.join(dir,'logs',id+'-'+suffix+'.log'),'a');try{code=await new Promise((resolve,reject)=>{const p=spawn(t.agent,args,{cwd:work,stdio:['ignore',log,log],shell:false});p.once('error',reject);p.once('close',c=>resolve(c??1));});}finally{fs.closeSync(log);}}catch(e){console.error('Task '+id+': '+e.message);}finally{change(b=>{const x=task(b,id);x.state=code===0?'Review':'Ready';x.exitCode=code;});}return code;}
const [cmd,sub,...rest]=process.argv.slice(2);
try{
if(cmd==='init'){init();console.log(dir);}
else if(cmd==='task'&&sub==='add'){console.log(change(b=>add(b,rest.join(' '))));}
else if(cmd==='task'&&sub==='list'||cmd==='status'){console.table(read().tasks);}
else if(cmd==='task'&&sub==='depend'){change(b=>{const t=task(b,rest[0]);if(!['Backlog','Ready'].includes(t.state)||!Number.isInteger(Number(rest[1]))||Number(rest[1])>=t.id)throw Error('Dependency must be an earlier task');task(b,rest[1]);t.deps=[...new Set([...t.deps,Number(rest[1])])];});}
else if(cmd==='task'&&sub==='move'){change(b=>move(b,rest[0],rest.slice(1).join(' ')));}
else if(cmd==='agent'&&sub==='assign'){change(b=>{const t=task(b,rest[0]);if(!['Backlog','Ready'].includes(t.state)||!['codex','claude','pi'].includes(rest[1]))throw Error('Invalid assignment');t.agent=rest[1];});}
else if(cmd==='memory'&&sub==='set'){change(b=>{b.memory=rest.join(' ');});}
else if(cmd==='memory'&&sub==='show'){console.log(read().memory);}
else if(cmd==='context'){console.table(context(root,[sub,...rest].filter(Boolean).join(' ')));}
else if(cmd==='route'){console.log(await decide([sub,...rest].filter(x=>x&&x!=='--jev').join(' '),{enabled:process.argv.includes('--jev')}));}
else if(cmd==='scout'){if(!process.argv.includes('--yes'))throw Error('Pi scout sends task and possibly source contents to its configured provider; pass --yes to consent');console.log(await scoutPaths(root,[sub,...rest].filter(x=>x&&x!=='--yes').join(' ')));}
else if(cmd==='plan'){const b=read();console.table(b.tasks.filter(t=>['Backlog','Ready'].includes(t.state)&&ready(b,t)));}
else if(cmd==='run'){if(!process.argv.includes('--yes'))throw Error('Review tasks and explicitly pass --yes to launch agents');const b=read();const ids=sub==='--parallel'?b.tasks.filter(t=>['Backlog','Ready'].includes(t.state)&&ready(b,t)&&t.agent).map(t=>t.id).slice(0,3):[Number(sub)];const results=await Promise.all(ids.map(launch));if(results.some(c=>c!==0))process.exitCode=1;}
else if(cmd==='start'){init();const token=randomUUID();const page=fs.readFileSync(fileURLToPath(new URL('./dashboard.html',import.meta.url)),'utf8').replace('__TOKEN__',token);const server=http.createServer(async(req,res)=>{res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');try{if(req.headers.host!=='127.0.0.1:4173')throw Error('Invalid host');if(req.method==='GET'&&req.url==='/'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(page);}if(req.headers['x-adt-token']!==token)throw Error('Unauthorized');res.setHeader('Content-Type','application/json');if(req.method==='GET'&&req.url==='/api/board')return res.end(JSON.stringify(read()));if(req.method==='POST'&&req.url==='/api/task'){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>64000)throw Error('Request too large');}const v=JSON.parse(raw);const result=change(b=>v.id?move(b,v.id,v.state):add(b,v.title,v.agent,v.deps));return res.end(JSON.stringify(result));}res.statusCode=404;res.end('{}');}catch(e){res.statusCode=400;res.end(JSON.stringify({error:e.message}));}});server.listen(4173,'127.0.0.1',()=>console.log('Open http://127.0.0.1:4173'));}
else console.log('adt context QUERY | route QUERY [--jev] | scout QUERY --yes | init | start | task add/list/depend/move | agent assign | plan | run ID --yes | run --parallel --yes | memory set/show | status');
}catch(e){console.error(e.message);process.exitCode=1;}
