import {readFile,readFileSync,realpathSync} from 'node:fs';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createHash} from 'node:crypto';
const workspace=process.env.CRAFT_WORKSPACE_ROOT;
if(!workspace) throw new Error('AST coverage requires an explicit workspace');
const root=realpathSync(workspace);
const config=JSON.parse(readFileSync(path.join(root,'.scratch','ast-coverage-config.json'),'utf8'));
const require=createRequire(path.join(config.depsRoot,'package.json'));
const {transformAsync}=await import(pathToFileURL(require.resolve('@babel/core')).href);
const {default:istanbul}=await import(pathToFileURL(require.resolve('babel-plugin-istanbul')).href);
const {default:typescript}=await import(pathToFileURL(require.resolve('@babel/plugin-transform-typescript')).href);
const {resolve:baseResolve}=await import(pathToFileURL(config.baseLoader).href);
const targets=new Set(JSON.parse(readFileSync(config.targets,'utf8')));
const read=promisify(readFile);
export const resolve=baseResolve;
export async function load(url,context,nextLoad){
 if(url.startsWith('file:') && targets.has(fileURLToPath(url))){
  const filename=fileURLToPath(url),source=await read(filename,'utf8');
  const result=await transformAsync(source,{filename,configFile:false,babelrc:false,sourceMaps:'inline',plugins:[[istanbul,{cwd:root,exclude:[]}],[typescript,{allowDeclareFields:true}]]});
  const flush=pathToFileURL(path.join(config.toolRoot,'flush.mjs')).href;
  const hash=createHash('sha256').update(source).digest('hex'),alias=`__craft_ast_register_${hash.slice(0,12)}`;
  const prefix=`import {registerSource as ${alias}} from ${JSON.stringify(flush)};\n${alias}(${JSON.stringify(filename)},${JSON.stringify(hash)});\n`;
  const output=result.code.startsWith('#!') ? result.code.replace(/^(#![^\n]*\n)/,(_,line)=>line+prefix) : prefix+result.code;
  return {format:'module',source:output,shortCircuit:true};
 }
 return nextLoad(url,context);
}
