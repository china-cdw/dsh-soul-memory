// 上线闸门：先备份 + 校验可回滚，再允许同步安装副本。
//
// 这是本地发布纪律的自动执行，不靠记性：
// - 备份源码目录、安装副本、可读记忆文件与全部图谱库（SQLite 用 VACUUM INTO 热备份）；
// - 对备份逐文件做 sha256 校验、对 SQLite 副本做 integrity_check；
// - 校验不通过直接退出，绝不同步安装副本；
// - 只有 `--deploy` 才同步，且同步前一定先完成上面的备份。
//
// 用法：
//   node scripts/release-gate.mjs --home E:/DSH/home --source E:/DSH/home/plugin/dsh-soul-memory \
//     --installed E:/DSH/home/profiles/desktop/node_modules/dsh-soul-memory
//   加 --deploy 才会同步安装副本。
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const SKIP = new Set(['.git', 'backups', '%SystemDrive%', 'NVIDIA Corporation']);

function parseArgs(argv) {
  const out = { home: null, source: null, installed: null, deploy: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--deploy') { out.deploy = true; continue; }
    if (a === '--home') out.home = argv[++i];
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--installed') out.installed = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else throw new Error('不认识的参数：' + a);
  }
  out.home = resolve(out.home || process.env.DSH_HOME || join(homedir(), '.dsh'));
  out.source = resolve(out.source || process.cwd());
  out.installed = resolve(out.installed || out.home + '/profiles/desktop/node_modules/dsh-soul-memory');
  return out;
}

function stamp(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function filterCopy(src, skipNodeModules = false) {
  const parts = String(src).replace(/\\/g, '/').split('/');
  if (parts.some(part => SKIP.has(part))) return false;
  if (skipNodeModules && parts.includes('node_modules')) return false;
  return true;
}

async function exists(path) {
  try { await stat(path); return true; } catch (e) { if (e?.code === 'ENOENT') return false; throw e; }
}

/** 流式哈希：图谱库有几百 MB，整文件读进内存会把 Node 堆撑爆。 */
async function sha256(path) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function copyTree(src, dst, { skipNodeModules = false } = {}) {
  if (!(await exists(src))) throw new Error('备份源不存在：' + src);
  await cp(src, dst, { recursive: true, filter: (s) => filterCopy(s, skipNodeModules) });
}

async function listFiles(dir, base = '') {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const rel = base ? base + '/' + entry.name : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

async function hashTree(dir) {
  const out = [];
  for (const rel of await listFiles(dir)) {
    const info = await sha256(join(dir, rel));
    out.push({ path: rel, ...info });
  }
  return out;
}

export async function backupReadable(home, dst) {
  const names = [
    'MEMORY.md', 'CODING.md', 'CODING.pending.json', 'LESSONS.jsonl', 'PERSONA.md', 'SOUL.md', 'SOUL-UI.json',
    'SESSION-MODES.json', 'DREAMING.json', 'index.json', 'QUESTIONS.jsonl', 'CHECKLISTS.jsonl',
    'CHECKLISTS.template.json', 'ALIASES.json', 'SENSITIVE_REVIEWS.jsonl',
  ];
  const out = [];
  for (const name of names) {
    const src = join(home, 'memory', name);
    if (!(await exists(src))) continue;
    const rel = 'memory/' + name;
    const info = await sha256(src);
    await cp(src, join(dst, rel));
    out.push({ path: rel, ...info });
  }
  const notes = join(home, 'memory', 'notes');
  if (await exists(notes)) {
    await copyTree(notes, join(dst, 'memory/notes'));
    for (const rel of await listFiles(notes)) {
      const info = await sha256(join(notes, rel));
      out.push({ path: 'memory/notes/' + rel, ...info });
    }
  }
  return out;
}

/** VACUUM INTO 是 SQLite 官方的热备份方式，能在 DSH 还在写库时拿到一致副本。 */
async function backupDatabases(home, dst) {
  const root = join(home, 'dsh-soul');
  const out = [];
  let profiles = [];
  try { profiles = await readdir(root, { withFileTypes: true }); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue;
    const src = join(root, entry.name, 'evolve.sqlite');
    if (!(await exists(src))) continue;
    const rel = 'dbs/' + entry.name + '.sqlite';
    const target = join(dst, rel);
    await mkdir(join(target, '..'), { recursive: true });
    const db = new DatabaseSync(src, { readOnly: true });
    try {
      const escaped = target.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    } finally { db.close(); }
    const check = new DatabaseSync(target, { readOnly: true });
    let result;
    try { result = check.prepare('PRAGMA integrity_check').get(); } finally { check.close(); }
    if (!result || result.integrity_check !== 'ok') throw new Error('数据库备份校验失败：' + rel);
    out.push({ path: rel, ...(await sha256(target)) });
  }
  return out;
}

async function verifyManifest(manifest, dir) {
  const files = [...manifest.files, ...manifest.dbs];
  for (const item of files) {
    const info = await sha256(join(dir, item.path));
    if (info.sha256 !== item.sha256 || info.bytes !== item.bytes) {
      throw new Error('备份校验不一致：' + item.path);
    }
  }
}

/** 部署同步：源码与安装副本经常是硬链接，fs.cp 会因 src===dest 报 EINVAL；逐文件按 inode 判断。 */
async function deploySync(source, installed) {
  for (const rel of await listFiles(source)) {
    const src = join(source, rel);
    const dst = join(installed, rel);
    const s = await stat(src);
    let d = null;
    try { d = await stat(dst); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
    if (d && d.dev === s.dev && d.ino === s.ino) continue;
    await mkdir(dirname(dst), { recursive: true });
    await cp(src, dst);
  }
}

async function gitHead(dir) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(); }
  catch { return ''; }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const version = JSON.parse(await readFile(join(opts.source, 'package.json'), 'utf8')).version;
  const dir = resolve(opts.out || join(opts.home, 'memory', 'backups', 'release-' + version + '-' + stamp()));
  if (await exists(dir)) throw new Error('备份目录已存在，不覆盖：' + dir);
  await mkdir(dir, { recursive: true });

  console.error('[gate] 备份源码目录');
  await copyTree(opts.source, join(dir, 'source'), { skipNodeModules: true });
  console.error('[gate] 备份安装副本');
  await copyTree(opts.installed, join(dir, 'installed'));
  console.error('[gate] 备份可读记忆文件');
  const readable = await backupReadable(opts.home, dir);
  console.error('[gate] 热备份图谱库');
  const dbs = await backupDatabases(opts.home, dir);
  console.error('[gate] 计算哈希清单');
  const manifest = {
    schema: 'dsh-soul-memory/release-gate@1',
    createdAt: new Date().toISOString(),
    version,
    head: await gitHead(opts.source),
    source: opts.source,
    installed: opts.installed,
    files: [
      ...(await hashTree(join(dir, 'source'))).map(f => ({ ...f, path: 'source/' + f.path })),
      ...(await hashTree(join(dir, 'installed'))).map(f => ({ ...f, path: 'installed/' + f.path })),
      ...readable,
    ],
    dbs,
    rollback: '把 source/ 或 installed/ 目录复制回对应位置；图谱库用 sqlite3 打开 dbs/<profile>.sqlite 后替换 evolve.sqlite。',
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await verifyManifest(manifest, dir);
  const verified = manifest.files.length + manifest.dbs.length;

  if (opts.deploy) {
    if (!(await exists(opts.installed))) throw new Error('安装副本目录不存在：' + opts.installed);
    await deploySync(opts.source, opts.installed);
    const installedVersion = JSON.parse(await readFile(join(opts.installed, 'package.json'), 'utf8')).version;
    if (installedVersion !== version) throw new Error('同步后版本不一致：' + installedVersion + ' != ' + version);
  }

  console.log(`备份完成并校验 ${verified} 个文件：${dir}`);
  console.log(`回滚说明见 ${join(dir, 'manifest.json')}`);
  console.log(opts.deploy ? `安装副本已同步到 ${version}` : '未加 --deploy，安装副本未改动');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error('上线闸门失败：' + (e && e.message ? e.message : String(e)));
    process.exitCode = 1;
  });
}
