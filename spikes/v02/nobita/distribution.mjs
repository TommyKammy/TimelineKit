import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
const root=process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const timeline=resolve(import.meta.dirname, "../../..");
const {chromium}=createRequire(root+"/package.json")("@playwright/test");
const {build}=createRequire(root+"/packages/element/package.json")("esbuild");
const temp=await mkdtemp(join(tmpdir(),"timeline-nobita-pack-"));
const run=(cmd,args,cwd)=>execFileSync(cmd,args,{cwd,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
try {
  const core=run("pnpm",["pack","--pack-destination",temp],root+"/packages/core").trim().split("\n").at(-1);
  const element=run("pnpm",["pack","--pack-destination",temp],root+"/packages/element").trim().split("\n").at(-1);
  await writeFile(join(temp,"package.json"),JSON.stringify({name:"spike-consumer",private:true,type:"module",dependencies:{"@nobita/core":`file:${core}`,"@nobita/element":`file:${element}`},pnpm:{overrides:{"@nobita/core":`file:${core}`}}}));
  run("pnpm",["install","--offline","--ignore-scripts"],temp);
  const manifest=JSON.parse(await readFile(join(temp,"node_modules/@nobita/element/package.json"),"utf8"));
  const module=await import(join(temp,"node_modules/@nobita/element/dist/index.js"));
  await writeFile(join(temp,"plain.mjs"),`import { createTimeline } from ${JSON.stringify(timeline+"/packages/element/dist/index.js")}; globalThis.plain = createTimeline;`);
  await writeFile(join(temp,"optional.mjs"),`import { createTimeline } from ${JSON.stringify(timeline+"/packages/element/dist/index.js")}; import { createEditor } from "@nobita/element"; globalThis.rich = [createTimeline, createEditor];`);
  const results={}; let richCode;
  for (const mode of ["plain","optional"]) {
    const output=await build({entryPoints:[join(temp,mode+".mjs")],bundle:true,format:"esm",platform:"browser",minify:true,write:false,metafile:true,logLevel:"silent"});
    if(mode==="optional") richCode=output.outputFiles[0].text;
    results[mode]={gzipBytes:gzipSync(output.outputFiles[0].contents).length,nobitaInputs:Object.keys(output.metafile.inputs).filter(x=>x.includes("node_modules") && x.includes("nobita"))};
  }
  const browser=await chromium.launch({headless:true});
  let browserEditor;
  try { const page=await browser.newPage(); await page.setContent("<div id=host></div>"); await page.addScriptTag({type:"module",content:richCode}); browserEditor=await page.evaluate(()=>{const e=globalThis.rich[1](document.querySelector("#host")); const ok=!!e.getDoc().blocks; e.destroy(); return ok;}); } finally {await browser.close();}
  const out={browserEditor,packedCore:core.split("/").at(-1),packedElement:element.split("/").at(-1),packedElementCoreDependency:manifest.dependencies["@nobita/core"],loadedCreateEditor:typeof module.createEditor,plain:results.plain,optional:{gzipBytes:results.optional.gzipBytes,nobitaInputCount:results.optional.nobitaInputs.length},deltaGzipBytes:results.optional.gzipBytes-results.plain.gzipBytes};
  console.log(JSON.stringify(out,null,2));
  if(!browserEditor || module.createEditor===undefined || results.plain.nobitaInputs.length || !results.optional.nobitaInputs.length) process.exitCode=1;
} catch (e) { console.error((e.stdout?.toString() || "") + (e.stderr?.toString() || "") + e.stack); process.exitCode=1; }
finally {await rm(temp,{recursive:true,force:true});}
