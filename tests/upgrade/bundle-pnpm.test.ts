import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = join(process.cwd(), 'scripts', 'bundle-pnpm.mjs')
const scriptUrl = pathToFileURL(script).href
const prelude = [
  `const m = await import(${JSON.stringify(scriptUrl)});`,
  'const fs = await import("node:fs"); const path = await import("node:path");',
  'const { createHash } = await import("node:crypto"); const { default: assert } = await import("node:assert/strict");',
  'const quiet = () => {}; const sri = body => "sha512-" + createHash("sha512").update(body).digest("base64");',
  'async function rejects(action, pattern) { try { await action(); } catch (error) { assert.match(error.message, pattern); return; } throw new Error("unexpected acceptance"); }',
  'function meta(spec) { return { name: spec.name, version: m.PNPM_VERSION, dist: {tarball:spec.tarballUrl, integrity:spec.integrity}, ...(spec.native ? {os:[spec.platform],cpu:[spec.arch]} : {}), ...(spec.libc ? {libc:[spec.libc]} : {}) }; }',
  'function mocked(spec, body, calls = []) { return async (url, options) => { calls.push({url,options}); assert.equal(options.redirect,"error"); if(url===spec.metadataUrl) return new Response(JSON.stringify(meta(spec))); assert.equal(url,spec.tarballUrl); if(spec.native) { const match = /^bytes=(\\d+)-(\\d+)$/.exec(options.headers.Range); assert.ok(match); const start=Number(match[1]), end=Number(match[2]); return new Response(body.subarray(start,end+1), {status:206, headers:{"content-range":`bytes ${start}-${end}/${body.length}`}}); } return new Response(body); }; }',
  'function fixture() { const base=path.join(process.cwd(),"hub-data"); fs.mkdirSync(base,{recursive:true}); assert.equal(fs.realpathSync(base),base); const root=fs.mkdtempSync(path.join(base,"e2e-pnpm-bundle-")); fs.writeFileSync(path.join(root,".dsh-hub-pnpm-owner.json"),JSON.stringify({owner:"dsh-hub-pnpm-bundle-v1",root,kind:"test"})); return {root,context:m.createContext(root)}; }',
  'function cleanup(root) { assert.equal(fs.realpathSync(root),root); assert.equal(path.dirname(root),path.join(process.cwd(),"hub-data")); assert.match(path.basename(root),/^e2e-pnpm-bundle-/); const owner=JSON.parse(fs.readFileSync(path.join(root,".dsh-hub-pnpm-owner.json"))); assert.equal(owner.root,root); assert.equal(owner.kind,"test"); fs.rmSync(root,{recursive:true}); }',
  'function image(target) { const b=Buffer.alloc(128); if(target.platform==="darwin") { b.writeUInt32LE(0xfeedfacf); b.writeUInt32LE(target.arch==="arm64"?0x0100000c:0x01000007,4); } else if(target.platform==="win32") { b.write("MZ");b.writeUInt32LE(64,0x3c);b.writeUInt32LE(0x4550,64);b.writeUInt16LE(target.arch==="arm64"?0xaa64:0x8664,68); } else { b.write("7f454c46",0,"hex");b[4]=2;b[5]=1;b.writeUInt16LE(0x3e,18); } return b; }'
].join('\n')

/** 原生 ESM subprocess 不需要脚本声明类型，不触发 bundler 的 main 入口。 */
function run(lines: string[]): string {
  return execFileSync(
    process.execPath,
    ['--input-type=module', '-e', [prelude, ...lines, 'process.stdout.write("ok");'].join('\n')],
    {
      encoding: 'utf8',
      timeout: 10_000
    }
  ).trim()
}

const fixtureRelease = [
  'const body=Buffer.from("verified fixture");',
  'const spec={...m.WRAPPER,bytes:body.length,integrity:sri(body)};'
]

describe('固定原生 pnpm 发布归档', () => {
  it('固定原生版本与五个平台白名单，跨 Windows 构建不推断为 macOS', () => {
    expect(
      run([
        'assert.equal(m.PNPM_VERSION,"12.29.0"); assert.equal(m.NODE_GYP_TAR_VERSION,"8.1.5");',
        'for(const [platform,arch] of [["darwin","arm64"],["darwin","x64"],["win32","x64"],["win32","arm64"],["linux","x64"]]) { const target=m.nativeArtifact(platform,arch); assert.ok(target.bytes>16*1024*1024); assert.equal(target.maxBytes,64*1024*1024); assert.match(target.integrity,/^sha512-/); }',
        'assert.equal(m.parseTarget(["--","--platform=win32","--arch","x64"],"darwin","arm64").name,"@pnpm/exe.win32-x64");',
        'for(const args of [["--platform=freebsd"],["--arch=ia32"],["--arch=x64","--arch=arm64"],["--url=https://other.invalid"],["--platform"]]) await rejects(()=>m.parseTarget(args,"darwin","arm64"),/平台|参数/);'
      ])
    ).toBe('ok')
  })

  it('import 无下载副作用；SHA512 算法接受匹配字节并拒绝固定 pin 不匹配', () => {
    expect(
      run([
        ...fixtureRelease,
        'm.verifyIntegrity(body,spec.integrity); await rejects(()=>m.verifyIntegrity(body),/integrity 校验失败/);'
      ])
    ).toBe('ok')
  })

  it('官方 metadata 与包体均校验，坏 pin 在包体取数前拒绝', () => {
    expect(
      run([
        ...fixtureRelease,
        'const calls=[]; assert.ok((await m.downloadArtifact(spec,{fetchImpl:mocked(spec,body,calls)})).equals(body)); assert.equal(calls.length,2);',
        'for(const bad of [{...meta(spec),name:"other"},{...meta(spec),version:"10.34.9"},{...meta(spec),dist:{tarball:"https://other.invalid/body",integrity:spec.integrity}},{...meta(spec),dist:{...meta(spec).dist,integrity:"sha512-untrusted"}}]) { let count=0; await rejects(()=>m.downloadArtifact(spec,{fetchImpl:async()=>{count++;return new Response(JSON.stringify(bad));}}),/官方元数据/); assert.equal(count,1); }',
        'await rejects(()=>m.downloadArtifact(spec,{fetchImpl:mocked(spec,Buffer.alloc(body.length))}),/integrity 校验失败/);'
      ])
    ).toBe('ok')
  })

  it('native metadata 的 OS/CPU/libc 必须匹配目标', () => {
    expect(
      run([
        'const target=m.nativeArtifact("linux","x64");',
        'for(const bad of [{...meta(target),os:["win32"]},{...meta(target),cpu:["arm64"]},{...meta(target),libc:["musl"]}]) { let count=0; await rejects(()=>m.downloadArtifact(target,{fetchImpl:async()=>{count++;return new Response(JSON.stringify(bad));}}),/官方元数据/); assert.equal(count,1); }'
      ])
    ).toBe('ok')
  })

  it('分段只取同一个固定 URL，206/Content-Range/最终完整 SRI 缺一不可', () => {
    expect(
      run([
        'const body=Buffer.alloc(6*1024*1024+37,17); const spec={...m.nativeArtifact("darwin","arm64"),bytes:body.length,integrity:sri(body)}; const calls=[];',
        'assert.ok((await m.downloadArtifact(spec,{fetchImpl:mocked(spec,body,calls)})).equals(body)); assert.equal(calls.length,3); assert.equal(new Set(calls.slice(1).map(call=>call.url)).size,1);',
        'for(const status of [200,206]) { await rejects(()=>m.downloadArtifact(spec,{fetchImpl:async(url)=>url===spec.metadataUrl?new Response(JSON.stringify(meta(spec))):new Response("wrong",{status,headers:{"content-range":"bytes 0-4/5"}})}),/Range 响应范围/); }',
        'await rejects(()=>m.downloadArtifact(spec,{fetchImpl:mocked(spec,Buffer.alloc(body.length))}),/integrity 校验失败/);'
      ])
    ).toBe('ok')
  })

  it('HTTP 错误、metadata/body 体积和共享读取 deadline 均拒绝', () => {
    expect(
      run([
        ...fixtureRelease,
        'for(const response of [new Response("denied",{status:403}),new Response("x".repeat(1024*1024+1))]) await rejects(()=>m.downloadArtifact(spec,{fetchImpl:async()=>response}),/HTTP 403|体积上限/);',
        'await rejects(()=>m.downloadArtifact({...spec,bytes:spec.maxBytes+1},{fetchImpl:async()=>new Response(JSON.stringify(meta(spec)))}),/超过下载体积/);',
        'const huge=Buffer.alloc(spec.maxBytes+1); await rejects(()=>m.downloadArtifact(spec,{fetchImpl:mocked(spec,huge)}),/体积上限/);',
        'const response=new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array([123]));}})); const keepAlive=setInterval(()=>{},1000);',
        'try { await rejects(()=>m.downloadArtifact(spec,{fetchImpl:async()=>response,timeoutMs:20}),/timeout/); } finally {clearInterval(keepAlive);}'
      ])
    ).toBe('ok')
  })

  it('环境代理必须显式启用，旧 Node 22 不得默默忽略', () => {
    expect(
      run([
        'm.assertProxyPolicy({},"22.0.0",[]); for(const version of ["22.21.0","24.5.0","26.14.0"]) m.assertProxyPolicy({NODE_USE_ENV_PROXY:"1",HTTPS_PROXY:"http://proxy.invalid"},version,[]);',
        'await rejects(()=>m.assertProxyPolicy({HTTPS_PROXY:"http://proxy.invalid"},"26.14.0",[]),/代理/); await rejects(()=>m.assertProxyPolicy({NODE_USE_ENV_PROXY:"1"},"22.20.0",[]),/代理/);'
      ])
    ).toBe('ok')
  })

  it('tar 清单拒绝越界、转义、链接、特殊文件与缺失类型', () => {
    expect(
      run([
        'm.validateArchiveListing("package/pnpm\\n","-rwx file\\n");',
        'for(const [name,type] of [["/absolute","-"],["package/../escape","-"],["package/./file","-"],["package/C:drive","-"],["package/link","l"],["package/hardlink","h"],["package/fifo","p"],["package/file",""]]) await rejects(()=>m.validateArchiveListing(name+"\\n",type?type+"rwx file\\n":""),/归档/);'
      ])
    ).toBe('ok')
  })

  it('Mach-O/PE/ELF 格式和 CPU 都校验，不能把 shell placeholder 当 native', () => {
    expect(
      run([
        'for(const [platform,arch] of [["darwin","arm64"],["darwin","x64"],["win32","arm64"],["win32","x64"],["linux","x64"]]) {const target=m.nativeArtifact(platform,arch);m.validateNativeMagic(image(target),target);await rejects(()=>m.validateNativeMagic(Buffer.from("exec node bin/pnpm.mjs"),target),/原生文件格式/);}',
        'await rejects(()=>m.validateNativeMagic(image(m.nativeArtifact("darwin","arm64")),m.nativeArtifact("darwin","x64")),/架构/); await rejects(()=>m.validateNativeMagic(image(m.nativeArtifact("win32","arm64")),m.nativeArtifact("win32","x64")),/架构/);'
      ])
    ).toBe('ok')
  })
})

describe('仓库私有缓存与 staging 所有权', () => {
  it('owner 写入失败只清理刚创建的 inode，不遗留 unowned cache', () => {
    expect(
      run([
        ...fixtureRelease,
        'const {root,context}=fixture();const {syncBuiltinESMExports}=await import("node:module");const original=fs.default.writeFileSync;',
        'try {fs.default.writeFileSync=(...args)=>{if(args[0]===path.join(context.cache,".dsh-hub-pnpm-owner.json"))throw new Error("fixture marker write failed");return original(...args);};syncBuiltinESMExports();await rejects(()=>m.loadArtifact(context,spec,{fetchImpl:mocked(spec,body),log:quiet}),/fixture marker write failed/);assert.equal(fs.existsSync(context.cache),false);assert.deepEqual(fs.readdirSync(context.build),[]);} finally {fs.default.writeFileSync=original;syncBuiltinESMExports();cleanup(root);}'
      ])
    ).toBe('ok')
  })

  it('缓存名称同时绑定版本和 SRI，命中重验 hash 且不再联网', () => {
    expect(
      run([
        ...fixtureRelease,
        'const {root,context}=fixture(); const calls=[]; const logs=[];',
        'try { const fetchImpl=mocked(spec,body,calls); await m.loadArtifact(context,spec,{fetchImpl,log:line=>logs.push(line)}); const cached=await m.loadArtifact(context,spec,{fetchImpl:async()=>{throw new Error("network on cache hit");},log:line=>logs.push(line)}); assert.ok(cached.equals(body));assert.equal(calls.length,2);assert.match(logs[1],/缓存命中.*重新验证 SHA512/);assert.ok(path.basename(m.cachePath(context,spec)).includes(`-${m.PNPM_VERSION}-`));assert.notEqual(m.cachePath(context,spec),m.cachePath(context,{...spec,integrity:sri(Buffer.from("other"))}));assert.deepEqual(fs.readdirSync(context.build),["pnpm-cache"]); } finally { cleanup(root); }'
      ])
    ).toBe('ok')
  })

  it('损坏缓存拒绝且不删除、不覆盖，不会退回未经验证下载', () => {
    expect(
      run([
        ...fixtureRelease,
        'const {root,context}=fixture();',
        'try {await m.loadArtifact(context,spec,{fetchImpl:mocked(spec,body),log:quiet});const file=m.cachePath(context,spec);fs.writeFileSync(file,"corrupt");await rejects(()=>m.loadArtifact(context,spec,{fetchImpl:async()=>{throw new Error("unexpected network");},log:quiet}),/integrity 校验失败/);assert.equal(fs.readFileSync(file,"utf8"),"corrupt");} finally {cleanup(root);}'
      ])
    ).toBe('ok')
  })

  it('拒绝 unowned cache/stage 与目录 symlink/junction，不接受任意 basename', () => {
    expect(
      run([
        ...fixtureRelease,
        'const {root,context}=fixture();',
        'const forged={...context,cache:path.join(context.build,"forged-cache")};',
        'try {await rejects(()=>m.loadArtifact(forged,spec,{fetchImpl:mocked(spec,body),log:quiet}),/未经授权/);assert.equal(fs.existsSync(forged.cache),false);fs.mkdirSync(context.stage);fs.writeFileSync(path.join(context.stage,"sentinel"),"keep");await rejects(()=>m.validateStageOwnership(context),/所有权/);assert.equal(fs.readFileSync(path.join(context.stage,"sentinel"),"utf8"),"keep");fs.mkdirSync(context.cache);await rejects(()=>m.loadArtifact(context,spec,{fetchImpl:mocked(spec,body),log:quiet}),/所有权/);fs.rmSync(context.cache,{recursive:true});const outside=path.join(root,"outside");fs.mkdirSync(outside);fs.symlinkSync(outside,context.cache,process.platform==="win32"?"junction":"dir");await rejects(()=>m.loadArtifact(context,spec,{fetchImpl:mocked(spec,body),log:quiet}),/符号链接/);await rejects(()=>m.createContext(path.join(root,"nested")),/隔离范围/);} finally {cleanup(root);}'
      ])
    ).toBe('ok')
  })

  it('损坏归档在创建临时目录前拒绝，已有 owned stage 字节不变', () => {
    expect(
      run([
        'const {root,context}=fixture();',
        'try {fs.mkdirSync(context.stage);fs.writeFileSync(path.join(context.stage,".dsh-hub-pnpm-owner.json"),JSON.stringify({owner:"dsh-hub-pnpm-bundle-v1",root,kind:"stage"}));fs.writeFileSync(path.join(context.stage,"sentinel"),"owned");await rejects(()=>m.stagePnpmArchives(Buffer.from("bad"),Buffer.from("bad"),m.nativeArtifact("darwin","arm64"),context),/integrity 校验失败/);assert.equal(fs.readFileSync(path.join(context.stage,"sentinel"),"utf8"),"owned");assert.deepEqual(fs.readdirSync(context.build),["pnpm-runtime"]);} finally {cleanup(root);}'
      ])
    ).toBe('ok')
  })

  it('自包含校验必须保留两平台 node-gyp wrapper、完整入口和许可证', () => {
    expect(
      run([
        'const {root,context}=fixture();const target=m.nativeArtifact(process.platform,process.arch);const directory=path.join(context.build,"fixture");',
        'try {fs.mkdirSync(directory);fs.writeFileSync(path.join(directory,"package.json"),JSON.stringify({name:"pnpm",version:m.PNPM_VERSION,optionalDependencies:{[target.name]:m.PNPM_VERSION}}));const entries=["dist/node-gyp-bin/node-gyp","dist/node-gyp-bin/node-gyp.cmd","dist/node_modules/node-gyp/bin/node-gyp.js","LICENSE","THIRD-PARTY-NOTICES.md","NATIVE-THIRD-PARTY-NOTICES.md"];for(const entry of entries){const file=path.join(directory,entry);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,"fixture");}const tarMetadata=path.join(directory,"dist/node_modules/tar/package.json");fs.mkdirSync(path.dirname(tarMetadata),{recursive:true});fs.writeFileSync(tarMetadata,JSON.stringify({name:"tar",version:m.NODE_GYP_TAR_VERSION}));const executable=path.join(directory,target.platform==="win32"?"pnpm.exe":"pnpm");fs.writeFileSync(executable,image(target));fs.chmodSync(executable,0o755);m.validatePnpmDirectory(directory,target);fs.writeFileSync(tarMetadata,JSON.stringify({name:"tar",version:"7.5.24"}));await rejects(()=>m.validatePnpmDirectory(directory,target),/tar 包名或版本不一致/);fs.rmSync(path.join(directory,"dist/node_modules/node-gyp/bin/node-gyp.js"));await rejects(()=>m.validatePnpmDirectory(directory,target),/ENOENT/);} finally {cleanup(root);}'
      ])
    ).toBe('ok')
  })

  it('builder 只保留嵌套 native pnpm，第三方声明不再被 markdown 黑名单删除', () => {
    const builder = readFileSync('electron-builder.yml', 'utf8')
    expect(builder).not.toContain('build/npm-runtime')
    expect(builder).toMatch(/from: build\/pnpm-runtime\s+to: pnpm-runtime/)
    expect(builder).not.toContain('!**/*.md')
    expect(builder).toContain('!**/.dsh-hub-pnpm-owner.json')
    expect(readFileSync(script, 'utf8')).not.toMatch(
      /npm-cli\.js|npm pack|execFileSync\([^\n]*install\.js/
    )
  })
})
