#!/usr/bin/env node
/**
 * 同步 GitHub 仓库贡献者列表到 README.md 与 README.en.md 的受控区块：
 *   <!-- AUTO-CONTRIBUTORS:START --> ... <!-- AUTO-CONTRIBUTORS:END -->
 *
 * 零运行时依赖（Node 18+ 原生 fetch）。在 GitHub Actions 中由 workflows/contributors.yml
 * 自动触发；本地也可直接运行 `node tools/sync-contributors.mjs` 预览或更新。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** 对重要历史 PR 保留细化贡献说明（新合并的贡献者会自动按 GitHub 记录动态生成行）。 */
export const CONTRIBUTOR_NOTES = {
  Ianzhyh: {
    zh: '项目作者与维护者（协议转换、AtRest 桥、控制台、DSH 插件与多号协同池）',
    en: 'Creator & maintainer (bridge, AtRest decryption, Web Console, DSH plugin, collaborative pool)',
  },
  BOIEN227: {
    zh: 'PR #38 / #40：Windows 系统托盘、静默后台启动、开机自启与上游更新提醒设计',
    en: 'PR #38 / #40: Windows system tray, silent launcher, autostart, and update notifications',
  },
  'sti-233': {
    zh: 'PR #41：识别 WorkBuddy 5.12.3+ `WorkBuddy-app.exe` 与 `versions/` 布局修复 AtRest 密钥获取',
    en: 'PR #41: Detect WorkBuddy 5.12.3+ `WorkBuddy-app.exe` and `versions/` layout for AtRest key extraction',
  },
  CherishLJ: {
    zh: 'PR #22 / #23：企业/教育账号配额接口对齐与链路加固（+406/−17）',
    en: 'PR #22 / #23: Enterprise/edu account quota endpoint support and hardening',
  },
  fanyinghao: {
    zh: 'PR #31：超过 64 字符的 MCP 工具名跨三协议可逆别名映射（+416/−56）',
    en: 'PR #31: Reversible aliasing for >64-char MCP tool names across all three APIs',
  },
  lenychang520: {
    zh: 'PR #2：补齐 `imageRequestPricing` / `imageRequestTarget`，修复 compact 崩溃（+175/−2）',
    en: 'PR #2: Add `imageRequestPricing` / `imageRequestTarget`, fix compact crash',
  },
  secretZZy: {
    zh: 'PR #29：README 标点与排版清理',
    en: 'PR #29: README punctuation cleanup',
  },
  liugangnhm: {
    zh: 'PR #19（经 PR #20 并入）：Claude Code 的 `[1m]` 后缀与 1M beta 头',
    en: 'PR #19 (via PR #20): Claude Code `[1m]` suffix and 1M context beta header',
  },
};

const HIDDEN_LOGINS = new Set(['workbuddy', 'web-flow', 'github-actions[bot]', 'dependabot[bot]']);

export function normalizeContributors(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Map();
  for (const item of rawList) {
    if (!item || typeof item.login !== 'string') continue;
    const login = item.login.trim();
    if (!login) continue;
    if (item.type && item.type !== 'User') continue;
    if (/\[bot\]$/i.test(login) || HIDDEN_LOGINS.has(login.toLowerCase())) continue;
    const prev = seen.get(login.toLowerCase());
    const count = Number(item.contributions) || 0;
    if (!prev || count > prev.contributions) {
      seen.set(login.toLowerCase(), {
        login,
        contributions: count,
        htmlUrl: item.html_url || `https://github.com/${login}`,
        avatarUrl: item.avatar_url || `https://github.com/${login}.png?size=96`,
      });
    }
  }
  return [...seen.values()].sort((a, b) => (b.contributions - a.contributions) || a.login.localeCompare(b.login));
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderContributorsBlock(contributors, lang = 'zh') {
  const isEn = lang === 'en';
  const rows = normalizeContributors(contributors);
  if (!rows.length) {
    return isEn
      ? '_No contributor records available yet._'
      : '_暂无贡献者记录。_';
  }

  const perRow = 7;
  const cells = rows.map((c) => {
    const label = escapeHtml(c.login);
    const avatar = escapeHtml(c.avatarUrl.includes('?') ? `${c.avatarUrl}&s=96` : `${c.avatarUrl}?s=96`);
    const url = escapeHtml(c.htmlUrl);
    const roleHint = CONTRIBUTOR_NOTES[c.login]?.[isEn ? 'en' : 'zh']
      || (isEn ? `${c.contributions} commits` : `${c.contributions} 次提交`);
    return `    <td align="center" valign="top" width="120">\n`
      + `      <a href="${url}" title="${label}: ${escapeHtml(roleHint)}">\n`
      + `        <img src="${avatar}" width="54" height="54" alt="@${label}" style="border-radius: 50%;" /><br />\n`
      + `        <sub><b>@${label}</b></sub>\n`
      + `      </a><br />\n`
      + `      <sub>${c.contributions} ${isEn ? (c.contributions === 1 ? 'commit' : 'commits') : 'commits'}</sub>\n`
      + `    </td>`;
  });

  const trs = [];
  for (let i = 0; i < cells.length; i += perRow) {
    trs.push(`  <tr>\n${cells.slice(i, i + perRow).join('\n')}\n  </tr>`);
  }

  const tableLines = rows.map((c) => {
    const note = CONTRIBUTOR_NOTES[c.login]?.[isEn ? 'en' : 'zh']
      || (isEn ? `Code contributions (${c.contributions} commits merged into \`main\`)` : `代码贡献（已并入 \`main\` 分支 ${c.contributions} 次提交）`);
    return `| [@${c.login}](${c.htmlUrl}) | ${note} |`;
  });

  const header = isEn
    ? '| Contributor | Contribution |\n|---|---|'
    : '| 贡献者 | 并入内容 |';
  const sep = isEn ? '' : '\n|---|---|';
  const caption = isEn
    ? '> Synced automatically from GitHub contributors by [`.github/workflows/contributors.yml`](.github/workflows/contributors.yml) (`node tools/sync-contributors.mjs`).'
    : '> 由 [`.github/workflows/contributors.yml`](.github/workflows/contributors.yml) 与 [`tools/sync-contributors.mjs`](tools/sync-contributors.mjs) 根据 GitHub 仓库真实提交记录自动更新。';

  return [
    '<table>',
    ...trs,
    '</table>',
    '',
    caption,
    '',
    `${header}${sep}`,
    ...tableLines,
  ].join('\n');
}

export function replaceAutoContributorsBlock(markdown, blockContent) {
  const startTag = '<!-- AUTO-CONTRIBUTORS:START -->';
  const endTag = '<!-- AUTO-CONTRIBUTORS:END -->';
  const i = markdown.indexOf(startTag);
  const j = markdown.indexOf(endTag);
  if (i < 0 || j < 0 || j < i) {
    throw new Error(`Missing ${startTag} / ${endTag} markers`);
  }
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const body = blockContent.replace(/\r?\n/g, eol);
  const before = markdown.slice(0, i + startTag.length);
  const after = markdown.slice(j);
  return `${before}${eol}${body}${eol}${after}`;
}

export async function fetchGitHubContributors(repo = process.env.GITHUB_REPOSITORY || 'Ianzhyh/workbuddy-to-dsh') {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'workbuddy-to-dsh-sync-contributors',
  };
  const token = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (token) headers.authorization = `Bearer ${token}`;

  const url = `https://api.github.com/repos/${repo}/contributors?per_page=100`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  return normalizeContributors(data);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const checkOnly = args.has('--check');
  const offlineFallback = args.has('--offline-ok');
  const repoArg = [...args].find((a) => a.startsWith('--repo='))?.slice(7);
  const repo = repoArg || process.env.GITHUB_REPOSITORY || 'Ianzhyh/workbuddy-to-dsh';

  let contributors = [];
  try {
    contributors = await fetchGitHubContributors(repo);
  } catch (err) {
    if (offlineFallback) {
      console.warn(`[sync-contributors] GitHub fetch skipped (${err.message})`);
      contributors = [
        { login: 'Ianzhyh', contributions: 100, html_url: 'https://github.com/Ianzhyh', avatar_url: 'https://avatars.githubusercontent.com/u/0?v=4' },
        { login: 'BOIEN227', contributions: 2, html_url: 'https://github.com/BOIEN227', avatar_url: 'https://github.com/BOIEN227.png?size=96' },
        { login: 'sti-233', contributions: 1, html_url: 'https://github.com/sti-233', avatar_url: 'https://github.com/sti-233.png?size=96' },
        { login: 'CherishLJ', contributions: 2, html_url: 'https://github.com/CherishLJ', avatar_url: 'https://github.com/CherishLJ.png?size=96' },
        { login: 'fanyinghao', contributions: 1, html_url: 'https://github.com/fanyinghao', avatar_url: 'https://github.com/fanyinghao.png?size=96' },
        { login: 'lenychang520', contributions: 1, html_url: 'https://github.com/lenychang520', avatar_url: 'https://github.com/lenychang520.png?size=96' },
        { login: 'secretZZy', contributions: 1, html_url: 'https://github.com/secretZZy', avatar_url: 'https://github.com/secretZZy.png?size=96' },
        { login: 'liugangnhm', contributions: 1, html_url: 'https://github.com/liugangnhm', avatar_url: 'https://github.com/liugangnhm.png?size=96' },
      ];
    } else {
      throw err;
    }
  }

  const targets = [
    { file: join(ROOT, 'README.md'), lang: 'zh' },
    { file: join(ROOT, 'README.en.md'), lang: 'en' },
  ];

  let changed = 0;
  for (const t of targets) {
    const orig = readFileSync(t.file, 'utf8');
    const block = renderContributorsBlock(contributors, t.lang);
    const next = replaceAutoContributorsBlock(orig, block);
    if (next !== orig) {
      changed += 1;
      if (!dryRun && !checkOnly) {
        writeFileSync(t.file, next, 'utf8');
        console.log(`Updated ${t.file} (${contributors.length} contributors)`);
      }
    }
  }

  if (checkOnly && changed > 0) {
    console.error(`Contributors block out of date in ${changed} file(s). Run: node tools/sync-contributors.mjs`);
    process.exit(1);
  }
  if (changed === 0) {
    console.log(`Contributors already up to date (${contributors.length} contributors).`);
  }
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntry) {
  main().catch((err) => {
    console.error('[sync-contributors] failed:', err);
    process.exit(1);
  });
}
