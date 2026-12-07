import type { Lang } from './lang.ts';
import type { TrustMode } from './types.ts';

export interface TrustCopy {
  label: Record<TrustMode, string>;
  help: Record<TrustMode, string>;
  bypassRisks: readonly string[];
  taskAccessHelp: string;
  taskAccessRisks: readonly string[];
}

const EN: TrustCopy = {
  label: { auto: 'Auto', open: 'Open', bypass: 'Bypass' },
  help: {
    auto: 'Default. Earned per goal from your track record: approvals upgrade, issues downgrade; your authority ceiling caps everything.',
    open: 'Pauses the authority ceiling so each goal follows its own level. Real-world actions still ask for your approval, and irreversible ones still require separate confirmation.',
    bypass: 'Real-world actions land without waiting for your approval, with a notification each time. Not recommended.',
  },
  bypassRisks: [
    'Prepared actions execute as soon as they are issued, without waiting for your review.',
    'Irreversible actions (network requests, desktop app clicks, pushing shared branches) cannot be undone.',
    'Models can misjudge: text read from web pages, documents, or chats may steer them toward the wrong action.',
    'Still enforced: allowed hosts and apps in Execution Scope, adversary review, Emergency Stop, sandbox and credential blocks; changes to permissions, guardrails, or workspaces still ask you.',
  ],
  taskAccessHelp: 'Off by default. When enabled, for tasks you initiate directly (antevoro tell, ⌘K, Lark DM), the assistant may dispatch an unsandboxed worker—similar to running Codex directly in your terminal. Proactive wakes remain sandboxed.',
  taskAccessRisks: [
    'Unsandboxed workers can read and write your home and credential directories, connect directly without the proxy, and use your signed-in CLIs.',
    'Untrusted text from web pages, documents, or chats could influence the assistant to dispatch an unsandboxed worker.',
    'Remaining guardrails: Emergency Stop, concurrency limits, token budgets, stall timeouts, and audit logs. Landing actions still go through the inbox, but direct actions taken by the worker itself cannot be intercepted there.',
  ],
};

const ZH: TrustCopy = {
  label: { auto: '自动', open: '全部放开', bypass: '落地不问' },
  help: {
    auto: '默认。它被信任到哪一步看每个目标的战绩：点头会升级，出事会降级；你设的权限上限压着它。',
    open: '暂停权限上限，各目标按自己的等级走。会碰世界的动作仍然每一次要你点头，不可撤销的还要单独确认。',
    bypass: '会碰世界的动作不等你点头就落地，每一次落地都会通知你。不建议开启。',
  },
  bypassRisks: [
    '它准备好的动作一发出就执行，你没有机会先看一眼。',
    '不可撤销的动作（发网络请求、点桌面应用的按钮、推送共享分支）做了就收不回。',
    '模型会判断错：它读到的网页、文档、聊天里的字，可能把它带到错的事上。',
    '仍然管着它的：执行范围里允许的网站和应用、对手复核、紧急停止、沙箱与凭据禁读；改权限、守卫、工作区目录的提议仍然问你。',
  ],
  taskAccessHelp: '默认关。开了之后，你主动说的话（antevoro tell、⌘K、飞书私聊）里，心智可以自己判断派不受沙箱限制的手，等于你自己在终端里用 codex。项目自己醒来做的事不受影响，仍是默认权限。',
  taskAccessRisks: [
    '这样的手能读写你的家目录和凭据目录，网络直连不经代理，用你本机已登录的 CLI。',
    '它读到的网页、文档、聊天里的字，可能把心智带到错的事上，派出一只不设限的手。',
    '管着它的只有紧急停止、并发数、预算、停滞超时和每一次的记录；落地（合并、推送、发消息）仍走收件箱，但手自己直接做的事收件箱管不到。',
  ],
};

export const trustCopy = (lang: Lang = 'en'): TrustCopy => (lang === 'zh' ? ZH : EN);

export const TRUST_LABEL: Record<TrustMode, string> = EN.label;
export const TRUST_HELP: Record<TrustMode, string> = EN.help;
export const BYPASS_RISKS: readonly string[] = EN.bypassRisks;
export const TASK_ACCESS_HELP: string = EN.taskAccessHelp;
export const TASK_ACCESS_RISKS: readonly string[] = EN.taskAccessRisks;
