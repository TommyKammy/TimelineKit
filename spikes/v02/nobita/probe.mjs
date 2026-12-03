import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
const nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const require = createRequire(nobita + "/package.json");
const { build } = createRequire(nobita + "/packages/element/package.json")("esbuild");
const { chromium } = require("@playwright/test");
const temp = await mkdtemp(join(tmpdir(), "timeline-nobita-"));
let browser, server;
try {
  await build({entryPoints:[nobita + "/packages/element/src/index.ts"], bundle:true, format:"esm", outfile:join(temp,"editor.js"), conditions:["nobita-source"], minify:true, logLevel:"silent"});
  server = createServer(async (req, res) => {
    if (req.url === "/editor.js") { res.setHeader("content-type","text/javascript"); res.end(await readFile(join(temp,"editor.js"))); }
    else { res.setHeader("content-type","text/html"); res.end("<!doctype html><div id=host></div>"); }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  browser = await chromium.launch({headless:true});
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async () => {
    const { createEditor } = await import("/editor.js");
    const block = (id,type,text) => ({id,type,text,props:{},children:[]});
    const doc = {version:1,id:"doc",title:"",blocks:[block("p","paragraph",[{text:"日本語\nEnglish "},{text:"bold",marks:{bold:true}},{text:" italic",marks:{italic:true}},{text:" link",marks:{link:"https://example.com/"}}]),block("l","bulleted",[{text:"項目"}])]};
    const host = document.querySelector("#host");
    let editor = createEditor(host,{doc});
    const saved = editor.getJSON();
    editor.destroy();
    editor = createEditor(host,{doc:saved});
    const roundtrip = JSON.stringify(JSON.parse(saved)) === JSON.stringify(editor.getDoc());
    const rendered = editor.root.textContent.includes("日本語") && editor.root.querySelector("[data-link]")?.getAttribute("data-link") === "https://example.com/";
    // Prototype: intercept within the editor shadow root before Nobita sees rich clipboard formats.
    editor.root.addEventListener("paste", event => {
      event.preventDefault(); event.stopImmediatePropagation();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      const transfer = new DataTransfer(); transfer.setData("text/plain", text);
      editor.paste("p", new ClipboardEvent("paste", {clipboardData:transfer}));
    }, {capture:true});
    editor.focus("p", 0);
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "PASTED");
    transfer.setData("text/html", "<img src=x onerror=alert(1)><b>ATTACK</b>");
    transfer.setData("application/x-nobita+json", "malicious");
    const target = editor.root.activeElement;
    target.dispatchEvent(new ClipboardEvent("paste", {bubbles:true,composed:true,cancelable:true,clipboardData:transfer}));
    const afterPaste = JSON.stringify(editor.getDoc());
    const pastePlain = afterPaste.includes("PASTED") && !afterPaste.includes("ATTACK") && !afterPaste.includes("onerror");
    // Test access loss: discard this editor and install a fresh instance in a new host.
    const old = editor; old.setDoc({...old.getDoc(), title:"secret"}, {history:true});
    old.destroy(); host.remove();
    const freshHost = document.createElement("div"); document.body.append(freshHost);
    const fresh = createEditor(freshHost); const freshUndo = fresh.undo();
    const freshClean = !JSON.stringify(fresh.getDoc()).includes("secret") && !JSON.stringify(fresh.getDoc()).includes("PASTED");
    const oldUndo = old.undo();
    const oldRetainsData = JSON.stringify(old.getDoc()).includes("PASTED");
    fresh.destroy();
    const privateHost=document.createElement("div"); document.body.append(privateHost);
    let privateEditor=createEditor(privateHost,{doc});
    const handle=Object.freeze({snapshot:()=>privateEditor ? privateEditor.getJSON() : null, undo:()=>privateEditor ? privateEditor.undo() : false, dispose:()=>{const current=privateEditor; privateEditor=null; current?.destroy(); privateHost.remove();}});
    const beforeDispose=handle.snapshot().includes("日本語"); handle.dispose();
    const revoked=beforeDispose && handle.snapshot()===null && handle.undo()===false;
    return {revoked,roundtrip,rendered,pastePlain,freshUndo,freshClean,oldUndo,oldRetainsData};
  });
  console.log(JSON.stringify({...result, browser: browser.version(), minifiedSourceBundleGzipBytes: gzipSync(await readFile(join(temp,"editor.js"))).length},null,2));
  if (!result.revoked || !result.roundtrip || !result.rendered || !result.pastePlain || result.freshUndo || !result.freshClean) process.exitCode=1;
} finally { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); await rm(temp,{recursive:true,force:true}); }
