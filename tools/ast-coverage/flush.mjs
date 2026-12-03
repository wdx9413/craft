import {writeFileSync,mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
export function registerSource(filename,digest){const sources=globalThis.__craftAstSources??={};if(sources[filename]&&sources[filename]!==digest)throw new Error('Coverage source changed during execution');sources[filename]=digest;}
const config=JSON.parse(readFileSync(join(process.env.CRAFT_WORKSPACE_ROOT,'.scratch','ast-coverage-config.json'),'utf8'));
const dir=config.coverageDir;
if(dir){
 mkdirSync(dir,{recursive:true});
 const owner=process.argv.includes('--project-insight-owner');let serial=0,interrupted=false;
 const flush=phase=>{try{writeFileSync(join(dir,`${process.pid}-${serial++}.json`),JSON.stringify({schema:'craft.ast-process.v1',pid:process.pid,owner,phase,interrupted,coverage:globalThis.__coverage__??{},sources:globalThis.__craftAstSources??{}}));}catch{process.stderr.write('Coverage flush failed\n');process.exitCode=1;}};
 process.on('exit',()=>flush('exit'));
 if(config.ownerSignalFlush===true&&owner)process.once('SIGTERM',()=>{interrupted=true;writeFileSync(join(dir,`${process.pid}.owner-incomplete`),'owner interrupted before natural exit\n');flush('signal');process.exit(143);});
 if(owner){const original=process.stdout.write;process.stdout.write=function(...args){flush('response');return original.apply(this,args)};}
}
