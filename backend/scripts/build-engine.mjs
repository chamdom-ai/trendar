#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '..');
const ROOT_DIR = path.resolve(BACKEND_DIR, '..');
const ENGINE_DIR = path.join(ROOT_DIR, 'security-engine');
const NATIVE_DIR = path.join(BACKEND_DIR, 'native');
const WINDOWS = process.platform === 'win32';
// Windows는 Visual Studio 없이 빌드하려고 GNU 툴체인(rustup)과 MinGW(WinLibs)를 쓴다.
const WIN_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu';
const WIN_TARGET = 'x86_64-pc-windows-gnu';

const profile = process.argv.includes('--debug') ? 'debug' : 'release';

function pathKey(env) {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

function onPath(exe) {
  for (const dir of (process.env[pathKey(process.env)] ?? '').split(path.delimiter)) {
    const file = path.join(dir, exe);
    if (dir && fs.existsSync(file)) return file;
  }
  return null;
}

function toolBin(name) {
  const exe = WINDOWS ? `${name}.exe` : name;
  const home = path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), '.cargo'), 'bin', exe);
  return onPath(exe) ?? (fs.existsSync(home) ? home : name);
}

function mingwBin() {
  const found = onPath('dlltool.exe');
  if (found) return path.dirname(found);
  const packages = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages');
  const winlibs = fs.existsSync(packages) ? fs.readdirSync(packages).filter((d) => d.startsWith('BrechtSanders.WinLibs.')) : [];
  for (const dir of winlibs) {
    const bin = path.join(packages, dir, 'mingw64', 'bin');
    if (fs.existsSync(path.join(bin, 'dlltool.exe'))) return bin;
  }
  throw new Error(
    '[build-engine] MinGW(dlltool·as)가 필요해요: winget install BrechtSanders.WinLibs.POSIX.MSVCRT --scope user\n' +
      `  그리고 Rust GNU 툴체인: rustup toolchain install ${WIN_TOOLCHAIN} --profile minimal`,
  );
}

const targetRoot = path.resolve(process.env.CARGO_TARGET_DIR ?? path.join(ENGINE_DIR, 'target'));
const buildArgs = ['build', '--manifest-path', path.join(ENGINE_DIR, 'Cargo.toml')];
if (profile === 'release') buildArgs.push('--release');
const env = { ...process.env };
let command = [process.env.CARGO ?? toolBin('cargo'), ...buildArgs];
if (WINDOWS) {
  if (process.arch !== 'x64') throw new Error(`[build-engine] Windows는 x64만 지원해요(지금 ${process.arch})`);
  // 툴체인 지정은 rustup을 거쳐야 한다(CARGO·PATH의 cargo가 rustup 프록시가 아닐 수 있음).
  command = [toolBin('rustup'), 'run', WIN_TOOLCHAIN, 'cargo', ...buildArgs, '--target', WIN_TARGET];
  const bin = mingwBin();
  const key = pathKey(env);
  env[key] = `${bin}${path.delimiter}${env[key] ?? ''}`;
  // 경로에 공백이 있어도 한 인자로 가도록 CARGO_ENCODED_RUSTFLAGS(0x1f 구분)로 넘긴다.
  const flags = env.CARGO_ENCODED_RUSTFLAGS
    ? env.CARGO_ENCODED_RUSTFLAGS.split('\x1f')
    : (env.RUSTFLAGS ?? '').split(/\s+/).filter(Boolean);
  env.CARGO_ENCODED_RUSTFLAGS = [...flags, `-Cdlltool=${path.join(bin, 'dlltool.exe')}`].join('\x1f');
  delete env.RUSTFLAGS;
  // napi-build(GNU)는 링크할 libnode.dll을 찾는다. N-API 함수는 실행 중에 node에서 찾으므로
  // 빌드 때만 node.exe를 그 이름으로 둔다(만든 모듈은 libnode.dll을 가져오지 않는다).
  const libnode = path.join(targetRoot, 'libnode');
  fs.mkdirSync(libnode, { recursive: true });
  const shim = path.join(libnode, 'libnode.dll');
  if (!fs.existsSync(shim) || fs.statSync(shim).size !== fs.statSync(process.execPath).size) fs.copyFileSync(process.execPath, shim);
  env.LIBNODE_PATH = libnode;
}

console.log(`[build-engine] ${command.slice(1).join(' ')}`);
execFileSync(command[0], command.slice(1), { stdio: 'inherit', env });

const targetDir = path.join(targetRoot, ...(WINDOWS ? [WIN_TARGET] : []), profile);
const libName =
  process.platform === 'darwin'
    ? 'libtrendar_engine_napi.dylib'
    : WINDOWS
      ? 'trendar_engine_napi.dll'
      : 'libtrendar_engine_napi.so';
const cliName = WINDOWS ? 'trendar-scan.exe' : 'trendar-scan';

const srcLib = path.join(targetDir, libName);
const srcCli = path.join(targetDir, cliName);

if (!fs.existsSync(srcLib)) {
  throw new Error(`[build-engine] expected native library not found: ${srcLib}`);
}

// 운영 이미지(Linux)는 trendar_engine.node, 그 밖의 OS는 OS 이름을 붙여 둔다 — 같은 폴더를
// Linux 컨테이너와 함께 써도 서로 덮어쓰지 않게(security-engine.js가 OS 이름 파일을 먼저 찾는다).
fs.mkdirSync(NATIVE_DIR, { recursive: true });
const dstNode = path.join(NATIVE_DIR, process.platform === 'linux' ? 'trendar_engine.node' : `trendar_engine.${process.platform}-${process.arch}.node`);
fs.copyFileSync(srcLib, dstNode);
console.log(`[build-engine] installed native addon -> ${dstNode}`);

if (fs.existsSync(srcCli)) {
  const dstCli = path.join(NATIVE_DIR, cliName);
  fs.copyFileSync(srcCli, dstCli);
  if (!WINDOWS) fs.chmodSync(dstCli, 0o755);
  console.log(`[build-engine] installed CLI binary  -> ${dstCli}`);
}
