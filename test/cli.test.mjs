import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
test('CLI task lifecycle and dependency gating',()=>{const cwd=mkdtempSync(join(tmpdir(),'adt-'));try{const run=(...args)=>spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8'});for(const args of [['init'],['task','add','First'],['task','add','Second'],['task','depend','2','1'],['agent','assign','2','codex']])assert.equal(run(...args).status,0);assert.notEqual(run('task','move','2','Done').status,0);assert.notEqual(run('run','2').status,0);assert.equal(run('task','move','1','Done').status,0);assert.equal(run('task','move','2','Review').status,0);assert.notEqual(run('task','move','1','Ready').status,0);assert.equal(run('memory','set','Project context').status,0);const b=JSON.parse(readFileSync(join(cwd,'.adt','board.json')));assert.equal(b.tasks[1].state,'Review');assert.equal(b.memory,'Project context');}finally{rmSync(cwd,{recursive:true,force:true});}});
