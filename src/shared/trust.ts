import type { TrustMode } from './types.ts';

// 权限模式的文案：设置页和 CLI 共用，别处不要另写一份

export const TRUST_LABEL: Record<TrustMode, string> = { auto: '自动', open: '全部放开', bypass: '落地不问' };

export const TRUST_HELP: Record<TrustMode, string> = {
  auto: '默认。它被信任到哪一步看每个目标的战绩：点头会升级，出事会降级；你设的权限上限压着它。',
  open: '暂停权限上限，各目标按自己的等级走。会碰世界的动作仍然每一次要你点头，不可撤销的还要单独确认。',
  bypass: '会碰世界的动作不等你点头就落地，每一次落地都会通知你。不建议开启。',
};

export const BYPASS_RISKS: readonly string[] = [
  '它准备好的动作一发出就执行，你没有机会先看一眼。',
  '不可撤销的动作（发网络请求、点桌面应用的按钮、推送共享分支）做了就收不回。',
  '模型会判断错：它读到的网页、文档、聊天里的字，可能把它带到错的事上。',
  '仍然管着它的：执行范围里允许的网站和应用、对手复核、紧急停止、沙箱与凭据禁读；改权限、守卫、工作区目录的提议仍然问你。',
];
