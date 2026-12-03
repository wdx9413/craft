import fs from 'node:fs';
import path from 'node:path';
export const REPOS=['craft','craft-common','craft-capability'];
const supported=new Set(['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs']);
const unsupported=new Set(['.py','.sh','.bash','.zsh','.go','.rs','.java','.kt','.swift','.c','.cc','.cpp','.h','.hpp','.cs','.rb','.pl','.php','.lua','.ps1','.vue','.svelte']);
export function decodeGitPath(raw){
 let value;
 if(raw.startsWith('"')){
  if(!raw.endsWith('"'))throw new Error('Invalid quoted Git path');const bytes=[];
  for(let i=1;i<raw.length-1;i++){
   if(raw[i]!=='\\'){const cp=raw.codePointAt(i);bytes.push(...Buffer.from(String.fromCodePoint(cp)));if(cp>0xffff)i++;continue;}
   const c=raw[++i];if(c===undefined)throw new Error('Invalid Git escape');
   if(/[0-7]/u.test(c)){const oct=raw.slice(i,i+3);if(!/^[0-7]{3}$/u.test(oct))throw new Error('Invalid Git octal escape');bytes.push(parseInt(oct,8));i+=2;continue;}
   const escapes={n:10,r:13,t:9,b:8,f:12,v:11,a:7,'\\':92,'"':34};if(!(c in escapes))throw new Error('Invalid Git escape');bytes.push(escapes[c]);
  }
  value=new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(bytes));
 }else value=raw.split('\t',1)[0];
 if(value==='/dev/null')return null;if(!value.startsWith('b/'))throw new Error('Unexpected diff path');return value.slice(2);
}
function isExecutable(name,root,repo){
 const parts=name.split('/');if(parts.some(x=>['tests','test','__tests__','fixtures','node_modules'].includes(x)))return false;
 if(/(?:\.d\.(?:ts|mts|cts)|\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs))$/u.test(name))return false;
 const ext=path.posix.extname(name).toLowerCase();if(unsupported.has(ext))throw new Error(`Unsupported changed executable requires coverage: ${name}`);if(supported.has(ext))return true;const source=safeSource(root,repo,name);const fd=fs.openSync(source,'r');let prefix;try{const buf=Buffer.alloc(2),count=fs.readSync(fd,buf,0,2,0);prefix=buf.subarray(0,count).toString();}finally{fs.closeSync(fd);}if(prefix==='#!'||(fs.statSync(source).mode&0o111)!==0)throw new Error(`Unsupported changed executable requires coverage: ${name}`);return false;
}
function safeSource(root,repo,name){
 const parts=name.split('/');if(!name||path.posix.isAbsolute(name)||name.includes('\\')||parts.some(x=>!x||x==='.'||x==='..'))throw new Error(`Unsafe source path: ${name}`);
 const base=fs.realpathSync(path.join(root,repo)),rr=path.relative(root,base);if(rr.startsWith('..'+path.sep)||rr==='..'||path.isAbsolute(rr))throw new Error(`Repository escapes snapshot: ${repo}`);
 const candidate=fs.realpathSync(path.join(base,...parts)),rel=path.relative(base,candidate);if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)||!fs.statSync(candidate).isFile())throw new Error(`Missing or escaping changed source: ${repo}/${name}`);return candidate;
}
export function inventory(root,manifest){
 root=fs.realpathSync(root);const result={};for(const repo of REPOS){
  const changed=new Map();let current=null,n=0;for(const line of fs.readFileSync(path.join(root,repo+'.baseline.diff'),'utf8').split(/\r?\n/u)){
   if(line.startsWith('+++ '))current=decodeGitPath(line.slice(4));
   else if(line.startsWith('@@ ')){const match=line.match(/\+(\d+)/u);if(!match)throw new Error('Invalid diff hunk');n=Number(match[1]);}
   else if(line.startsWith('+')&&!line.startsWith('+++')){if(current===null)throw new Error('Added line without target');if(!changed.has(current))changed.set(current,new Set());changed.get(current).add(n++);}
   else if(!line.startsWith('-')&&!line.startsWith('\\'))n++;
  }
  for(const name of Object.keys(manifest[repo].untracked)){if(isExecutable(name,root,repo)){const source=safeSource(root,repo,name);changed.set(name,new Set(fs.readFileSync(source,'utf8').split('\n').map((_,i)=>i+1)));}}
  result[repo]=new Map();for(const [name,lines] of changed)if(isExecutable(name,root,repo))result[repo].set(name,{source:safeSource(root,repo,name),lines});
 }return result;
}
