import {
  ArrowLeft,
  CaretDown,
  CaretRight,
  ChartBar,
  ChatCircleText,
  Check,
  CheckCircle,
  Copy,
  Info,
  MagnifyingGlass,
  Pulse,
  SlidersHorizontal,
  SquaresFour,
  Stack,
  Target,
  Tray,
  Warning,
  X,
  type IconProps as PhosphorProps,
} from '@phosphor-icons/react';

// A + C 组合：一级主导航保留 Phosphor Duotone 柔和双色锚点，页面内仅留基础功能符号与状态标识

export interface IconProps {
  size?: number;
  className?: string;
  weight?: PhosphorProps['weight'];
}

const wrap = (Comp: React.ComponentType<PhosphorProps>, defaultWeight: PhosphorProps['weight'], defaultSize = 16) =>
  ({ size = defaultSize, weight = defaultWeight, className }: IconProps) => (
    <Comp size={size} weight={weight} className={className} aria-hidden="true" />
  );

// 一级主导航（柔和双色）
export const IconInbox = wrap(Tray, 'duotone', 16);
export const IconOverview = wrap(SquaresFour, 'duotone', 16);
export const IconTarget = wrap(Target, 'duotone', 16);
export const IconActivity = wrap(Pulse, 'duotone', 16);
export const IconMemory = wrap(Stack, 'duotone', 16);
export const IconMetrics = wrap(ChartBar, 'duotone', 16);
export const IconSettings = wrap(SlidersHorizontal, 'duotone', 16);
export const IconMessage = wrap(ChatCircleText, 'duotone', 15);

// 通用功能微符号与状态提示
export const IconClose = wrap(X, 'regular', 14);
export const IconSearch = wrap(MagnifyingGlass, 'regular', 14);
export const IconChevronDown = wrap(CaretDown, 'regular', 13);
export const IconChevronRight = wrap(CaretRight, 'regular', 13);
export const IconArrowLeft = wrap(ArrowLeft, 'regular', 14);
export const IconCheck = wrap(Check, 'bold', 13);
export const IconCopy = wrap(Copy, 'regular', 13);
export const IconCheckCircle = wrap(CheckCircle, 'duotone', 16);
export const IconAlert = wrap(Warning, 'duotone', 16);
export const IconInfo = wrap(Info, 'duotone', 16);
