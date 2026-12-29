import {strict as assert} from "node:assert";
import {readdirSync,readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {relative,resolve,dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
const base=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const digest=p=>createHash("sha256").update(readFileSync(p)).digest("hex");
export function inventory(dir){
  const entries={};
  function visit(root){
    for(const item of readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      assert(!item.isSymbolicLink(),"Package links not supported");
      const file=join(root,item.name),path=relative(dir,file).replaceAll("\\","/");
      if(path==="manifest.json"||path==="tmp")continue;
      if(item.isDirectory())visit(file);
      else {assert(item.isFile());entries[path]=digest(file);}
    }
  }
  visit(dir);
  return entries;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const manifest=JSON.parse(readFileSync(join(base,"manifest.json")));
  const current=inventory(base);
  assert.deepStrictEqual(current,manifest.files,"Install incomplete or modified. Re-extract into an empty directory.");
  console.log("Agent_VMware "+manifest.version+" - "+Object.keys(current).length+" files verified");
}
