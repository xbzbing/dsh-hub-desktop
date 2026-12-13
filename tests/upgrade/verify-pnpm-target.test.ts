import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const hook = pathToFileURL(join(process.cwd(), 'scripts', 'verify-pnpm-target.mjs')).href
const bundler = pathToFileURL(join(process.cwd(), 'scripts', 'bundle-pnpm.mjs')).href
const prelude = [
  `const hook=await import(${JSON.stringify(hook)});const m=await import(${JSON.stringify(bundler)});`,
  'const fs=await import("node:fs");const path=await import("node:path");const {createRequire}=await import("node:module");const require=createRequire(import.meta.url);const builderRequire=createRequire(require.resolve("electron-builder"));const {Arch}=builderRequire("builder-util");const {default:assert}=await import("node:assert/strict");',
  'const base=path.join(process.cwd(),"hub-data");fs.mkdirSync(base,{recursive:true});assert.equal(fs.realpathSync(base),base);const root=fs.mkdtempSync(path.join(base,"e2e-pnpm-target-"));fs.writeFileSync(path.join(root,"owner.json"),JSON.stringify({root,owner:"pnpm-target-hook-test"}));',
  'function image(arch) {const b=Buffer.alloc(128);b.write("MZ");b.writeUInt32LE(64,0x3c);b.writeUInt32LE(0x4550,64);b.writeUInt16LE(arch==="arm64"?0xaa64:0x8664,68);return b;}',
  'function fixture(arch="x64") {const target=m.nativeArtifact("win32",arch);const appOutDir=path.join(root,"output-"+arch);const resources=path.join(appOutDir,"actual-resources");const directory=path.join(resources,"pnpm-runtime","pnpm");fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,"package.json"),JSON.stringify({name:"pnpm",version:m.PNPM_VERSION,optionalDependencies:{[target.name]:m.PNPM_VERSION,"@pnpm/exe.win32-x64":m.PNPM_VERSION,"@pnpm/exe.win32-arm64":m.PNPM_VERSION}}));for(const entry of ["dist/node-gyp-bin/node-gyp","dist/node-gyp-bin/node-gyp.cmd","dist/node_modules/node-gyp/bin/node-gyp.js","LICENSE","THIRD-PARTY-NOTICES.md","NATIVE-THIRD-PARTY-NOTICES.md"]){const file=path.join(directory,entry);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,"fixture");}const tarMetadata=path.join(directory,"dist/node_modules/tar/package.json");fs.mkdirSync(path.dirname(tarMetadata),{recursive:true});fs.writeFileSync(tarMetadata,JSON.stringify({name:"tar",version:m.NODE_GYP_TAR_VERSION}));fs.writeFileSync(path.join(directory,"pnpm.exe"),image(arch));return {directory,context:{electronPlatformName:"win32",arch:Arch[arch],appOutDir,packager:{getResourcesDir:(out)=>{assert.equal(out,appOutDir);return resources;}}}};}',
  'async function rejects(action,pattern){try{await action();}catch(error){assert.match(error.message,pattern);return;}throw new Error("hook accepted invalid resource");}',
  'try {'
].join('\n')

function run(lines: string[]): string {
  const cleanup =
    ' } finally {assert.equal(fs.realpathSync(root),root);const owner=JSON.parse(fs.readFileSync(path.join(root,"owner.json")));assert.equal(owner.root,root);assert.equal(owner.owner,"pnpm-target-hook-test");fs.rmSync(root,{recursive:true});} process.stdout.write("ok");'
  return execFileSync(
    process.execPath,
    ['--input-type=module', '-e', [prelude, ...lines, cleanup].join('\n')],
    {
      encoding: 'utf8',
      timeout: 10_000
    }
  ).trim()
}

describe('afterPack 原生 pnpm 目标门禁', () => {
  it('使用 builder-util 的准确 enum，不接受 unknown/ia32/universal 或构建主机回退', () => {
    expect(
      run([
        'assert.equal(Arch.x64,1);assert.equal(Arch.arm64,3);assert.equal(hook.targetFromContext({electronPlatformName:"win32",arch:Arch.x64}).arch,"x64");',
        'for(const arch of [99,NaN,"1",Arch.ia32,Arch.universal]) await rejects(()=>hook.targetFromContext({electronPlatformName:"win32",arch}),/架构|目标平台/);'
      ])
    ).toBe('ok')
  })

  it('检查实际 resources 而非源 staging；x64 与 arm64 的 PE 都可只读验证', () => {
    expect(
      run([
        'const original=console.log;console.log=()=>{};try{for(const arch of ["x64","arm64"]){const f=fixture(arch);await hook.default(f.context);}}finally{console.log=original;}'
      ])
    ).toBe('ok')
  })

  it('CPU 错配在 afterPack 阶段失败，不执行 foreign binary', () => {
    expect(
      run([
        'const f=fixture("arm64");f.context.arch=Arch.x64;await rejects(()=>hook.default(f.context),/架构不匹配/);'
      ])
    ).toBe('ok')
  })

  it('wrapper metadata 错版或缺失 node-gyp/许可证均拒绝', () => {
    expect(
      run([
        'const f=fixture();const manifestFile=path.join(f.directory,"package.json");const manifest=JSON.parse(fs.readFileSync(manifestFile));fs.writeFileSync(manifestFile,JSON.stringify({...manifest,version:"12.5.1"}));await rejects(()=>hook.default(f.context),/包名或版本/);fs.writeFileSync(manifestFile,JSON.stringify(manifest));',
        'for(const entry of ["dist/node-gyp-bin/node-gyp.cmd","dist/node_modules/node-gyp/bin/node-gyp.js","LICENSE","NATIVE-THIRD-PARTY-NOTICES.md"]){const file=path.join(f.directory,entry);const saved=fs.readFileSync(file);fs.rmSync(file);await rejects(()=>hook.default(f.context),/ENOENT/);fs.writeFileSync(file,saved);}'
      ])
    ).toBe('ok')
  })

  it('拒绝不属于 appOutDir 的 resources 或缺少资源目录 API', () => {
    expect(
      run([
        'const f=fixture();await rejects(()=>hook.default({...f.context,packager:{}}),/资源目录上下文/);await rejects(()=>hook.default({...f.context,packager:{getResourcesDir:()=>path.join(root,"outside")}}),/授权根目录/);'
      ])
    ).toBe('ok')
  })

  it('资源中的 node-gyp 目录不能通过 symlink/junction 借用包外文件', () => {
    expect(
      run([
        'const f=fixture();const dist=path.join(f.directory,"dist");const outside=path.join(root,"borrowed-dist");fs.renameSync(dist,outside);fs.symlinkSync(outside,dist,process.platform==="win32"?"junction":"dir");await rejects(()=>hook.default(f.context),/链接/);'
      ])
    ).toBe('ok')
  })

  it('配置真实 afterPack hook，并由 electron-builder 原生 resolver 加载', () => {
    expect(readFileSync('electron-builder.yml', 'utf8')).toContain(
      'afterPack: ./scripts/verify-pnpm-target.mjs'
    )
    expect(
      run([
        'const {resolveFunction}=builderRequire("app-builder-lib/out/util/resolve");const fn=await resolveFunction(undefined,"./scripts/verify-pnpm-target.mjs","afterPack",process.cwd());assert.equal(typeof fn,"function");const original=console.log;console.log=()=>{};try{await fn(fixture().context);}finally{console.log=original;}'
      ])
    ).toBe('ok')
  })
})
