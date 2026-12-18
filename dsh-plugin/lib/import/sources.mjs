/**
 * 本机可导入的客户端数据源清单与探测（只读路径判断）。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 本机所有「有对话数据」的客户端。
 *
 * 为什么不止 WorkBuddy：本机实测同时装着
 *   · WorkBuddy（国内）        ~/.workbuddy/projects      398MB / 87 会话
 *   · WorkBuddyAI（国际版）    ~/.workbuddy-ai/projects   278MB / 50 会话
 *   · Qoder                    ~/.qoder/projects          371MB / 418 会话
 *   · Codex                    ~/.codex/sessions          229MB / 39 会话
 *
 * **四种格式全都支持**（`kind` 决定用哪个解析器）：
 *   · workbuddy —— `{type:'message', role, content[]}`（国内与国际版共用）
 *   · qoder     —— `{type:'user'|'assistant', message:{content[]}}`
 *   · codex     —— `{type:'response_item', payload:{type:'message', …}}`
 *
 * `db` 是用于取 cwd/title 的 sqlite（只有 WorkBuddy 系有）。
 */
export const CLIENT_SOURCES = [
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    nameEn: 'WorkBuddy (CN)',
    kind: 'workbuddy',
    projects: join(homedir(), '.workbuddy', 'projects'),
    db: join(homedir(), '.workbuddy', 'workbuddy.db'),
  },
  {
    id: 'workbuddy-ai',
    name: 'WorkBuddyAI（国际版）',
    nameEn: 'WorkBuddy AI (Intl)',
    kind: 'workbuddy',
    projects: join(homedir(), '.workbuddy-ai', 'projects'),
    db: join(homedir(), '.workbuddy-ai', 'workbuddy.db'),
  },
  {
    id: 'qoder',
    name: 'Qoder',
    nameEn: 'Qoder',
    kind: 'qoder',
    projects: join(homedir(), '.qoder', 'projects'),
    db: '',
  },
  {
    id: 'codex',
    name: 'Codex',
    nameEn: 'Codex',
    kind: 'codex',
    projects: join(homedir(), '.codex', 'sessions'),
    db: '',
  },
];

/** 列出本机存在的客户端（有数据目录的）。 */
export function detectClients() {
  return CLIENT_SOURCES
    .filter((c) => existsSync(c.projects))
    .map((c) => ({
      id: c.id,
      name: c.name,
      nameEn: c.nameEn,
      kind: c.kind,
      path: c.projects,
      supported: true,
    }));
}
