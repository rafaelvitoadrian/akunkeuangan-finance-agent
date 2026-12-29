import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=process.cwd();
let count=0;
function walk(directory){
 for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
  const filename=path.join(directory,entry.name);
  if(entry.isDirectory())walk(filename);
  else if(/\.(ts|js|mjs)$/.test(entry.name)){
   const content=fs.readFileSync(filename,'utf8');
   for(const match of content.matchAll(/(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s*)['"](\.[^'"]+)['"]/g)){
    const resolved=path.resolve(path.dirname(filename),match[1]);
    assert(resolved.startsWith(root+path.sep),'Import escapes repository: '+path.relative(root,filename));
    const candidates=[resolved,resolved.replace(/\.js$/,'.ts')];
    assert(candidates.some(file=>fs.existsSync(file)),'Missing dependency: '+match[1]);
    count++;
   }
  }
 }
}
for(const directory of ['src','vendor','tests'])walk(path.join(root,directory));
const pkg=JSON.parse(fs.readFileSync('package.json','utf8'));
assert(!Object.values({...pkg.dependencies,...pkg.devDependencies}).some(value=>/^(file:|link:|workspace:)/.test(value)),'Local package dependency found');
console.log('Verified '+count+' local imports stay inside the standalone repository.');
