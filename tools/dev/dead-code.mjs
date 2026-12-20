/**
 * 死代码扫描器（零依赖、证据优先）。
 *
 * 用法：
 *   node tools/dev/dead-code.mjs                    # 输出 Markdown 到 stdout
 *   node tools/dev/dead-code.mjs --out dead-code-report.md
 *   node tools/dev/dead-code.mjs --json             # 机器可读 JSON
 *   node tools/dev/dead-code.mjs --allowlist path   # 指定 allowlist（默认 tools/dev/dead-code-allowlist.json）
 *
 * 只做「能拿出证据」的判断，不删任何文件：
 *   1. 无引用文件：没有任何相对 import（含模板字符串静态前缀）/ 路径提及 /
 *      包入口/脚本/文档引用 / 目录扫描 + spawn 动态发现；
 *   2. 无引用导出：完全无人引用、仅本文件使用（可去 export）、仅测试/文档引用；
 *   3. 重复实现：同名导出、规范化后完全相同的函数体、内容完全相同的文件。
 *   allowlist 用于人工确认后抑制已知的误报/刻意保留项；未命中的 allowlist 条目会
 *   在报告里标为 stale，防止它悄悄过期。
 *
 * 排除生成物/快照：dsh-plugin/vendor、dashboard/public、web/dist、node_modules。
 * 限制（报告里也会写明）：文本/标识符级扫描，无法证明动态字符串拼接/反射调用；
 * 因此清单是「待人工确认的候选」，不是自动删除指令。
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CODE_EXT = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx']);
const TEXT_EXT = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.json', '.md', '.yml', '.yaml', '.txt',
  '.html', '.cmd', '.sh', '.ps1', '.toml', '.patch',
]);
const EXCLUDE_PREFIXES = [
  'dsh-plugin/vendor/',
  'dashboard/public/',
  'web/dist/',
  'web/node_modules/',
  'node_modules/',
  '.git/',
];
const isExcluded = (rel) => EXCLUDE_PREFIXES.some((p) => rel === p.slice(0, -1) || rel.startsWith(p));
// 扫描产物/评估报告本身会列出候选符号与路径；不排除会让下一轮扫描把报告当引用（自污染）。
const ANALYSIS_DOCS = new Set(['dead-code-report.md', 'fix_plan.md', 'api-header-audit.md', 'env-injection-audit.md']);
const isTestFile = (rel) => /(^|\/)(tests?|__tests__)\//.test(rel) || /\.(test|spec)\.(mjs|js|cjs|ts|tsx)$/.test(rel);
const isCodeFile = (rel) => CODE_EXT.has(rel.slice(rel.lastIndexOf('.')).toLowerCase());
const isTextFile = (rel) => TEXT_EXT.has(rel.slice(rel.lastIndexOf('.')).toLowerCase());
const toPosix = (p) => p.replace(/\\/g, '/');
const norm = (p) => toPosix(p).replace(/^\.\//, '');
const ALLOWLIST_DEFAULT = 'tools/dev/dead-code-allowlist.json';

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] || '' : '';
const allowIdx = args.indexOf('--allowlist');
const allowFile = allowIdx >= 0 ? args[allowIdx + 1] || '' : ALLOWLIST_DEFAULT;

function loadAllowlist() {
  const out = { source: '', files: new Map(), exports: new Map() };
  const rel = allowFile ? norm(allowFile) : '';
  if (!rel) return out;
  const abs = resolve(ROOT, rel);
  if (!existsSync(abs)) return out;
  let data;
  try {
    data = JSON.parse(readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`allowlist 解析失败：${rel}：${e.message}`, { cause: e });
  }
  out.source = rel;
  for (const item of Array.isArray(data.files) ? data.files : []) {
    const p = typeof item === 'string' ? item : item?.path;
    if (!p || typeof p !== 'string') continue;
    out.files.set(norm(p), typeof item === 'object' && item?.reason ? String(item.reason) : '');
  }
  for (const item of Array.isArray(data.exports) ? data.exports : []) {
    if (!item || typeof item.file !== 'string' || typeof item.name !== 'string') continue;
    out.exports.set(`${norm(item.file)}:${item.name}`, item.reason ? String(item.reason) : '');
  }
  return out;
}
const allowlist = loadAllowlist();
const allowMatched = { files: new Set(), exports: new Set() };

function trackedFiles() {
  const r = spawnSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files 失败：${String(r.stderr || '').trim()}`);
  return r.stdout.split('\0').filter(Boolean).map(norm);
}

const allFiles = trackedFiles().filter((f) => !isExcluded(f) && !ANALYSIS_DOCS.has(f)
  && f !== ALLOWLIST_DEFAULT && f !== allowlist.source);
const codeFiles = allFiles.filter((f) => isCodeFile(f));
const sourceCodeFiles = codeFiles.filter((f) => !isTestFile(f));
const textFiles = allFiles.filter((f) => isTextFile(f));

/** 读文本（带缓存）；超大文件跳过内容扫描（只保留路径信息）。 */
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const contentCache = new Map();
function readText(rel) {
  if (contentCache.has(rel)) return contentCache.get(rel);
  let text = '';
  try {
    const abs = join(ROOT, rel);
    const st = existsSync(abs) ? readFileSync(abs) : null;
    text = st && st.length <= MAX_SCAN_BYTES ? st.toString('utf8') : '';
  } catch { text = ''; }
  contentCache.set(rel, text);
  return text;
}
const linesCache = new Map();
function linesOf(rel) {
  if (linesCache.has(rel)) return linesCache.get(rel);
  const lines = readText(rel).split(/\r?\n/);
  linesCache.set(rel, lines);
  return lines;
}
const lineOfIndex = (text, idx) => {
  let n = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
};

// ── 1) 入口文件 & 路径提及 ───────────────────────────────────────────────
const entryReasons = new Map();
const addEntry = (rel, reason) => {
  const r = norm(rel);
  if (!r) return;
  if (!entryReasons.has(r)) entryReasons.set(r, new Set());
  entryReasons.get(r).add(reason);
};

function collectEntriesFromJson(rel) {
  const text = readText(rel);
  let pkg;
  try { pkg = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return; }
  const mark = (v, reason) => {
    if (typeof v === 'string') {
      const clean = norm(v.replace(/^\.\//, ''));
      if (clean && !clean.includes('*') && allFiles.includes(clean)) addEntry(clean, reason);
      return;
    }
    if (Array.isArray(v)) { for (const x of v) mark(x, reason); return; }
    if (v && typeof v === 'object') { for (const x of Object.values(v)) mark(x, reason); }
  };
  if (pkg.main) mark(pkg.main, `${rel}#main`);
  if (pkg.exports) mark(pkg.exports, `${rel}#exports`);
  if (pkg.bin) mark(pkg.bin, `${rel}#bin`);
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  for (const [name, cmd] of Object.entries(scripts)) {
    for (const m of String(cmd || '').matchAll(/(?:^|\s)([^\s"'`]+\.(?:mjs|js|cjs|ts|tsx))\b/g)) {
      const relPath = norm(m[1]);
      if (allFiles.includes(relPath)) addEntry(relPath, `${rel}#scripts.${name}`);
    }
  }
}

collectEntriesFromJson('package.json');
collectEntriesFromJson('dsh-plugin/package.json');
for (const f of allFiles) {
  if (/^(eslint\.config\.[cm]?js|vite\.config\.[cm]?[jt]s|tsconfig.*\.json|jsconfig\.json)$/.test(f)) {
    addEntry(f, '工具链约定自动加载');
  }
  if (f.endsWith('.d.ts')) addEntry(f, '类型声明自动包含');
}

// 所有文本文件里出现的「带扩展名的路径 token」，用于发现脚本/代码 join 拼接/文档命令引用
const pathTokens = new Map(); // token -> [{file,line}]
const TOKEN_RE = /[A-Za-z0-9_./\\@-]+\.(?:mjs|js|cjs|ts|tsx)\b/g;
for (const file of textFiles) {
  const lines = linesOf(file);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes('.')) continue;
    for (const m of line.matchAll(TOKEN_RE)) {
      const tok = norm(m[0]).replace(/^\/+/, '');
      if (!tok || tok.length > 240) continue;
      if (!pathTokens.has(tok)) pathTokens.set(tok, []);
      pathTokens.get(tok).push({ file, line: i + 1 });
    }
  }
}

const codeByBasename = new Map();
for (const f of codeFiles) {
  const b = f.slice(f.lastIndexOf('/') + 1);
  if (!codeByBasename.has(b)) codeByBasename.set(b, []);
  codeByBasename.get(b).push(f);
}

const resolvedImports = new Map(); // target -> Set(importer)
const addImport = (target, importer) => {
  if (!resolvedImports.has(target)) resolvedImports.set(target, new Set());
  resolvedImports.get(target).add(importer);
};

function resolveRelative(fromFile, spec) {
  const clean = spec.split('?')[0].split('#')[0];
  if (!clean) return null;
  let base;
  if (clean.startsWith('/')) base = norm(clean.slice(1));
  else base = norm(join(dirname(fromFile), clean));
  const candidates = [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}.ts`, `${base}.tsx`,
    `${base}/index.mjs`, `${base}/index.js`, `${base}/index.cjs`, `${base}/index.ts`, `${base}/index.tsx`];
  return candidates.find((c) => allFiles.includes(c)) || null;
}

const IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s*)['"]([^'"]+)['"]/g;
const URL_RE = /new\s+URL\s*\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
/** 模板字符串动态 import：静态前缀能唯一确定目标文件时算引用（如 `../lib/x.mjs?t=${Date.now()}`）。 */
const TPL_IMPORT_RE = /(?:import\s*\(\s*|require\s*\(\s*)`([^`]*)`/g;
const dynamicRefs = new Map(); // target -> [{file,line,kind,evidence}]
const addDynamicRef = (target, importer, line, evidence) => {
  if (!dynamicRefs.has(target)) dynamicRefs.set(target, []);
  dynamicRefs.get(target).push({ file: importer, line, kind: 'dynamic', evidence });
};
for (const file of codeFiles) {
  const text = readText(file);
  for (const re of [IMPORT_RE, URL_RE]) {
    for (const m of text.matchAll(re)) {
      const spec = m[1];
      if (!spec || !(spec.startsWith('.') || spec.startsWith('/'))) continue;
      const target = resolveRelative(file, spec);
      if (target) addImport(target, file);
    }
  }
  for (const m of text.matchAll(TPL_IMPORT_RE)) {
    const raw = m[1] || '';
    const staticPart = raw.includes('${') ? raw.slice(0, raw.indexOf('${')) : raw;
    const spec = staticPart.split('?')[0].split('#')[0];
    if (!spec || !(spec.startsWith('.') || spec.startsWith('/'))) continue;
    const target = resolveRelative(file, spec);
    if (!target) continue;
    addImport(target, file);
    addDynamicRef(target, file, lineOfIndex(text, m.index), `模板 import（${file}:${lineOfIndex(text, m.index)}）`);
  }
  // 动态拼接路径：new URL('./x', import.meta.url) 已覆盖；文本路径 token 另外统计
}

// 目录扫描 + spawn 的测试运行器（tools/dev/run-ui-tests.mjs 这类）：
// 动态发现 `test-*.mjs` + 内容标记（如 './ui-harness.mjs'），再把命中的文件交给子进程执行。
// 不做这一步会把整批真实在跑的 UI 测试误报成"无引用文件"。
const SPAWN_RE = /\b(?:spawnSync|spawn|execFileSync|execFile)\s*\(/;
const CONTENT_MARKER_RE = /\.includes\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*\)/g;
const DISCOVERY_RE = /(?:^|[=(,:\s])\/(\^[^/\n]+?\.(?:mjs|js|cjs|ts|tsx)[^/\n]*?)\/([a-z]*)/g;
for (const file of sourceCodeFiles) {
  const text = readText(file);
  if (!/\breaddirSync\s*\(/.test(text) || !SPAWN_RE.test(text)) continue;
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
  const prefix = dir ? `${dir}/` : '';
  const siblings = allFiles.filter((f) => f !== file && f.startsWith(prefix) && !f.slice(prefix.length).includes('/'));
  if (!siblings.length) continue;
  const markers = [...text.matchAll(CONTENT_MARKER_RE)].map((m) => m[2]);
  for (const m of text.matchAll(DISCOVERY_RE)) {
    let re;
    try { re = new RegExp(m[1], m[2]); } catch { continue; }
    const line = lineOfIndex(text, m.index + m[0].indexOf('/'));
    for (const target of siblings) {
      const name = target.slice(prefix.length);
      if (!re.test(name)) continue;
      if (markers.length && !markers.some((marker) => readText(target).includes(marker))) continue;
      addDynamicRef(target, file, line, `目录扫描 + spawn（${file}:${line}）`);
    }
  }
}

// 命中某文件路径的证据（去掉自引用与 import 行重复不区分，保留原始证据）
const mentions = new Map(); // rel -> [{file,line,token}]
for (const [tok, hits] of pathTokens) {
  const targets = new Set();
  if (allFiles.includes(tok)) targets.add(tok);
  for (const f of allFiles) {
    if (f !== tok && f.endsWith('/' + tok)) targets.add(f);
  }
  if (!tok.includes('/')) {
    const byBase = codeByBasename.get(tok);
    if (byBase && byBase.length === 1) targets.add(byBase[0]);
  }
  for (const target of targets) {
    if (!isCodeFile(target)) continue;
    if (!mentions.has(target)) mentions.set(target, []);
    for (const h of hits) {
      if (h.file === target) continue;
      mentions.get(target).push({ ...h, token: tok });
    }
  }
}

function refsOfFile(rel) {
  const imp = [...(resolvedImports.get(rel) || [])].map((file) => ({ file, line: 0, kind: 'import' }));
  const men = (mentions.get(rel) || []).map((h) => ({ file: h.file, line: h.line, kind: 'path' }));
  const dyn = (dynamicRefs.get(rel) || []).map((x) => ({ file: x.file, line: x.line, kind: 'dynamic', evidence: x.evidence }));
  const all = [...imp, ...men, ...dyn];
  // 去重（同 file 有 import / 动态引用时按种类+行去重）
  const seen = new Set();
  return all.filter((x) => {
    const k = `${x.file}:${x.kind === 'import' ? 0 : x.line}:${x.kind}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// 入口/测试文件不算死文件
const rawDeadFiles = [];
for (const rel of codeFiles) {
  if (entryReasons.has(rel) || isTestFile(rel)) continue;
  const refs = refsOfFile(rel);
  if (refs.length > 0) continue;
  const abs = join(ROOT, rel);
  const st = existsSync(abs) ? readFileSync(abs) : Buffer.alloc(0);
  rawDeadFiles.push({ file: rel, bytes: st.length, lines: linesOf(rel).length });
}
const deadFiles = rawDeadFiles.filter((f) => {
  if (allowlist.files.has(f.file)) { allowMatched.files.add(f.file); return false; }
  return true;
});
deadFiles.sort((a, b) => a.file.localeCompare(b.file));

// ── 2) 导出引用分析 ─────────────────────────────────────────────────────
function extractExports(rel) {
  const text = readText(rel);
  const out = [];
  const seen = new Set();
  const add = (name, line, form) => {
    if (!name || name === 'default' || seen.has(`${name}:${line}`)) return;
    seen.add(`${name}:${line}`);
    out.push({ name, line, form });
  };
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineAt = (idx) => {
    let lo = 0; let hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  for (const m of text.matchAll(/^[ \t]*export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    add(m[1], lineAt(m.index), 'decl');
  }
  for (const m of text.matchAll(/^[ \t]*export\s*\{([\s\S]*?)\}\s*(?:from\s*['"][^'"]+['"])?/gm)) {
    const line = lineAt(m.index);
    for (const raw of m[1].split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const m2 = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part);
      if (m2) add(m2[2] || m2[1], line, 're-export');
    }
  }
  return out;
}

const exportsByFile = new Map();
const exportNames = new Set();
const exportDeclPositions = new Set(); // file:line:name
for (const rel of sourceCodeFiles) {
  const list = extractExports(rel);
  if (!list.length) continue;
  exportsByFile.set(rel, list);
  for (const ex of list) {
    exportNames.add(ex.name);
    exportDeclPositions.add(`${rel}:${ex.line}:${ex.name}`);
  }
}

// 一次扫描所有文本文件，统计导出名出现位置（按代码/测试/文档分类）
const occurrences = new Map(); // name -> [{file,line}]
for (const name of exportNames) occurrences.set(name, []);
if (exportNames.size) {
  const wordRe = /[A-Za-z_$][\w$]*/g;
  for (const file of textFiles) {
    const lines = linesOf(file);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      for (const m of line.matchAll(wordRe)) {
        const tok = m[0];
        if (exportNames.has(tok)) occurrences.get(tok).push({ file, line: i + 1 });
      }
    }
  }
}

const publicEntryFiles = new Set();
for (const rel of ['package.json', 'dsh-plugin/package.json']) {
  const text = readText(rel);
  let pkg;
  try { pkg = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { continue; }
  const walk = (v) => {
    if (typeof v === 'string') {
      const c = norm(v.replace(/^\.\//, ''));
      if (allFiles.includes(c)) publicEntryFiles.add(c);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(pkg.main); walk(pkg.exports); walk(pkg.bin);
}

const unusedExportsAll = [];     // 完全无引用
const internalOnlyAll = [];      // 仅同文件使用（可去 export）
const testOnlyOrDocOnlyAll = []; // 仅测试/文档引用
for (const [rel, list] of exportsByFile) {
  const isTest = isTestFile(rel);
  if (isTest) continue;
  for (const ex of list) {
    const occ = (occurrences.get(ex.name) || []).filter((o) => !exportDeclPositions.has(`${o.file}:${o.line}:${ex.name}`));
    const extCode = [];
    const extTest = [];
    const extDoc = [];
    const sameFile = [];
    for (const o of occ) {
      if (!isTextFile(o.file)) continue;
      if (o.file === rel) { sameFile.push(o); continue; }
      if (isCodeFile(o.file)) {
        if (isTestFile(o.file)) extTest.push(o); else extCode.push(o);
      } else extDoc.push(o);
    }
    if (publicEntryFiles.has(rel)) continue; // 公共入口导出：外部 dsh 运行时消费，不判死
    const item = { file: rel, line: ex.line, name: ex.name, form: ex.form,
      refs: { code: extCode.slice(0, 5), sameFile: sameFile.slice(0, 5), tests: extTest.slice(0, 5), docs: extDoc.slice(0, 5) },
      counts: { code: extCode.length, sameFile: sameFile.length, tests: extTest.length, docs: extDoc.length } };
    if (!extCode.length && !extTest.length && !extDoc.length && !sameFile.length) unusedExportsAll.push(item);
    else if (!extCode.length && !extTest.length && !extDoc.length && sameFile.length) internalOnlyAll.push(item);
    else if (!extCode.length && extTest.length && !extDoc.length) testOnlyOrDocOnlyAll.push({ ...item, kind: '仅测试引用' });
    else if (!extCode.length && !extTest.length && extDoc.length) testOnlyOrDocOnlyAll.push({ ...item, kind: '仅文档提及' });
  }
}
const applyExportAllowlist = (list) => {
  const out = [];
  for (const x of list) {
    const key = `${x.file}:${x.name}`;
    if (allowlist.exports.has(key)) { allowMatched.exports.add(key); continue; }
    out.push(x);
  }
  return out;
};
const sortByLoc = (a, b) => a.file.localeCompare(b.file) || a.line - b.line;
const unusedExports = applyExportAllowlist(unusedExportsAll).sort(sortByLoc);
const internalOnly = applyExportAllowlist(internalOnlyAll).sort(sortByLoc);
const testOnlyOrDocOnly = applyExportAllowlist(testOnlyOrDocOnlyAll)
  .sort((a, b) => (a.kind === b.kind ? sortByLoc(a, b) : a.kind.localeCompare(b.kind)));

const allowlistHit = {
  files: [...allowlist.files.entries()].filter(([p]) => allowMatched.files.has(p)).map(([path, reason]) => ({ path, reason })),
  exports: [...allowlist.exports.entries()].filter(([key]) => allowMatched.exports.has(key)).map(([key, reason]) => {
    const idx = key.lastIndexOf(':');
    return { file: key.slice(0, idx), name: key.slice(idx + 1), reason };
  }),
};
const allowlistStale = [
  ...[...allowlist.files.keys()].filter((p) => !allowMatched.files.has(p)).map((path) => ({ type: 'file', path })),
  ...[...allowlist.exports.keys()].filter((k) => !allowMatched.exports.has(k)).map((key) => ({ type: 'export', key })),
];

// 同名导出（重复实现线索）
const byExportName = new Map();
for (const [rel, list] of exportsByFile) {
  if (isTestFile(rel)) continue;
  for (const ex of list) {
    if (!byExportName.has(ex.name)) byExportName.set(ex.name, []);
    byExportName.get(ex.name).push({ file: rel, line: ex.line });
  }
}
const duplicateExportNames = [...byExportName.entries()]
  .filter(([, list]) => new Set(list.map((x) => x.file)).size > 1)
  .map(([name, list]) => ({ name, defs: list.sort(sortByLoc) }))
  .sort((a, b) => a.name.localeCompare(b.name));

// 精确重复函数体（规范化空白/注释后逐字符相同）
function stripCommentsAndStrings(src) {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += n || ''; i += 2; continue; }
      if (c === quote) quote = '';
      i += 1;
      continue;
    }
    if (c === '/' && n === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      out += '\n';
      i = nl + 1;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    out += c;
    i += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function extractFunctions(rel) {
  const raw = readText(rel);
  const out = [];
  const starts = [];
  const declRe = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  for (const m of raw.matchAll(declRe)) starts.push({ name: m[1], index: m.index + (m[0].startsWith('\n') ? 1 : 0), kind: 'function' });
  const arrowRe = /(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g;
  for (const m of raw.matchAll(arrowRe)) starts.push({ name: m[1], index: m.index + (m[0].startsWith('\n') ? 1 : 0), kind: 'arrow' });
  for (const s of starts) {
    const brace = raw.indexOf('{', s.index);
    if (brace < 0) continue;
    let depth = 0;
    let end = -1;
    let i = brace;
    let quote = '';
    while (i < raw.length) {
      const c = raw[i];
      const n = raw[i + 1];
      if (quote) {
        if (c === '\\') { i += 2; continue; }
        if (c === quote) quote = '';
        i += 1; continue;
      }
      if (c === '/' && n === '/') { const nl = raw.indexOf('\n', i); i = nl < 0 ? raw.length : nl; continue; }
      if (c === '/' && n === '*') { const e = raw.indexOf('*/', i + 2); i = e < 0 ? raw.length : e + 2; continue; }
      if (c === "'" || c === '"' || c === '`') { quote = c; i += 1; continue; }
      if (c === '{') depth += 1;
      else if (c === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
      i += 1;
    }
    if (end < 0) continue;
    const body = raw.slice(brace, end + 1);
    const normalized = stripCommentsAndStrings(body);
    if (normalized.length < 80) continue; // 太短的多半是 getter/包装，噪声大
    out.push({ file: rel, name: s.name, line: lineOfIndex(raw, s.index), normalized,
      hash: createHash('sha256').update(normalized).digest('hex').slice(0, 16), lines: body.split(/\r?\n/).length });
  }
  return out;
}

const funcGroups = new Map();
for (const rel of sourceCodeFiles) {
  if (isTestFile(rel)) continue;
  for (const fn of extractFunctions(rel)) {
    if (!funcGroups.has(fn.hash)) funcGroups.set(fn.hash, []);
    funcGroups.get(fn.hash).push(fn);
  }
}
const duplicateFunctions = [...funcGroups.values()]
  .filter((g) => new Set(g.map((x) => x.file)).size > 1)
  .map((g) => ({ hash: g[0].hash, defs: g.map(({ normalized, ...rest }) => rest).sort(sortByLoc), sampleLines: g[0].lines }))
  .sort((a, b) => b.sampleLines - a.sampleLines || sortByLoc(a.defs[0], b.defs[0]));

// 内容完全相同的文件
const fileHashes = new Map();
for (const rel of textFiles) {
  if (isTestFile(rel)) continue;
  const text = readText(rel);
  if (text.length < 200) continue;
  const h = createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
  if (!fileHashes.has(h)) fileHashes.set(h, []);
  fileHashes.get(h).push(rel);
}
const duplicateFiles = [...fileHashes.values()].filter((g) => g.length > 1).map((g) => g.sort());

const report = {
  generatedAt: new Date().toISOString(),
  scope: {
    trackedFiles: allFiles.length,
    codeFiles: codeFiles.length,
    sourceCodeFiles: sourceCodeFiles.length,
    excluded: EXCLUDE_PREFIXES,
    limitations: '文本/标识符级扫描，动态拼接/反射/外部运行时消费可能造成误报；清单仅作人工确认用，不自动删除。',
  },
  summary: {
    deadFiles: deadFiles.length,
    unusedExports: unusedExports.length,
    internalOnlyExports: internalOnly.length,
    testOrDocOnlyExports: testOnlyOrDocOnly.length,
    duplicateExportNames: duplicateExportNames.length,
    duplicateFunctionGroups: duplicateFunctions.length,
    duplicateFileGroups: duplicateFiles.length,
    allowlistedFiles: allowlistHit.files.length,
    allowlistedExports: allowlistHit.exports.length,
    staleAllowlistEntries: allowlistStale.length,
  },
  allowlist: {
    source: allowlist.source || '(未找到 allowlist)',
    matchedFiles: allowlistHit.files,
    matchedExports: allowlistHit.exports,
    stale: allowlistStale,
  },
  deadFiles,
  unusedExports,
  internalOnly,
  testOnlyOrDocOnly,
  duplicateExportNames,
  duplicateFunctions,
  duplicateFiles,
};

const refStr = (refs) => {
  const parts = [];
  if (refs.code?.length) parts.push('code: ' + refs.code.map((r) => `${r.file}:${r.line}`).join(', '));
  if (refs.sameFile?.length) parts.push('same: ' + refs.sameFile.slice(0, 3).map((r) => `L${r.line}`).join(', '));
  if (refs.tests?.length) parts.push('test: ' + refs.tests.map((r) => `${r.file}:${r.line}`).join(', '));
  if (refs.docs?.length) parts.push('doc: ' + refs.docs.map((r) => `${r.file}:${r.line}`).join(', '));
  return parts.join('; ');
};

function renderMarkdown() {
  const L = [];
  L.push('# 死代码候选清单（自动扫描，供人工确认）');
  L.push('');
  L.push(`生成时间：${report.generatedAt}`);
  L.push(`扫描范围：${report.scope.trackedFiles} 个受版本控制文件（排除 ${EXCLUDE_PREFIXES.join('、')}）；代码文件 ${report.scope.codeFiles} 个。`);
  L.push('');
  L.push('> 限制：文本/标识符级扫描。动态字符串拼接、反射调用、外部运行时按约定消费（非包入口）可能误报。');
  L.push('> 程序不会自动删除任何东西；请按分节确认后再分批删。');
  L.push('');
  L.push('## 汇总');
  L.push('');
  for (const [k, v] of Object.entries(report.summary)) L.push(`- ${k}: ${v}`);
  L.push('');
  L.push('## 1. 无引用文件候选');
  L.push('');
  if (!deadFiles.length) L.push('（无）');
  for (const f of deadFiles) L.push(`- \`${f.file}\`（${f.lines} 行 / ${f.bytes} B）— 无相对 import、无路径提及、非入口/脚本/测试`);
  L.push('');
  L.push('## 2. 完全无引用导出');
  L.push('');
  if (!unusedExports.length) L.push('（无）');
  for (const x of unusedExports) L.push(`- \`${x.file}:${x.line}\` \`${x.name}\`（${x.form}）— 声明外 0 次引用`);
  L.push('');
  L.push('## 3. 仅文件内使用的导出（可去掉 export 关键字，不能直接删实现）');
  L.push('');
  if (!internalOnly.length) L.push('（无）');
  for (const x of internalOnly) L.push(`- \`${x.file}:${x.line}\` \`${x.name}\` — 同文件引用 ${x.counts.sameFile} 次（${refStr({ sameFile: x.refs.sameFile })}），无外部引用`);
  L.push('');
  L.push('## 4. 仅测试/仅文档引用的导出');
  L.push('');
  if (!testOnlyOrDocOnly.length) L.push('（无）');
  for (const x of testOnlyOrDocOnly) L.push(`- [${x.kind}] \`${x.file}:${x.line}\` \`${x.name}\` — ${refStr(x.refs)}`);
  L.push('');
  L.push('## 5. 同名导出（可能重复实现）');
  L.push('');
  if (!duplicateExportNames.length) L.push('（无）');
  for (const x of duplicateExportNames) L.push(`- \`${x.name}\`：${x.defs.map((d) => `\`${d.file}:${d.line}\``).join('、')}`);
  L.push('');
  L.push('## 6. 规范化后完全相同的函数体（跨文件）');
  L.push('');
  if (!duplicateFunctions.length) L.push('（无）');
  for (const g of duplicateFunctions) L.push(`- (~${g.sampleLines} 行，hash ${g.hash})：${g.defs.map((d) => `\`${d.file}:${d.line}\` \`${d.name}\``).join('、')}`);
  L.push('');
  L.push('## 7. 内容完全相同的文件');
  L.push('');
  if (!duplicateFiles.length) L.push('（无）');
  for (const g of duplicateFiles) L.push(`- ${g.map((f) => `\`${f}\``).join(' = ')}`);
  L.push('');
  L.push(`## 8. allowlist 命中（来源：${report.allowlist.source}）`);
  L.push('');
  const allowedCount = allowlistHit.files.length + allowlistHit.exports.length;
  if (!allowedCount && !allowlistStale.length) L.push('（无）');
  for (const x of allowlistHit.files) L.push(`- [file] \`${x.path}\` — ${x.reason || '（未写原因）'}`);
  for (const x of allowlistHit.exports) L.push(`- [export] \`${x.file}\` \`${x.name}\` — ${x.reason || '（未写原因）'}`);
  for (const x of allowlistStale) L.push(`- [stale] ${x.type === 'file' ? `\`${x.path}\`` : `\`${x.key}\``} — 已不再是候选，应从 allowlist 移除`);
  L.push('');
  return L.join('\n');
}

const output = jsonMode ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown();
if (outFile) {
  writeFileSync(resolve(ROOT, outFile), output, 'utf8');
  console.error(`已写入 ${outFile}`);
  if (!jsonMode) console.error(JSON.stringify(report.summary, null, 2));
} else {
  process.stdout.write(output);
}
