import {
  ArrowCounterClockwise,
  ArrowLeft,
  ArrowsClockwise,
  ArrowsOutSimple,
  ArrowUp,
  CaretDown,
  CaretRight,
  ChartBar,
  ChatCircleText,
  Check,
  CheckCircle,
  Copy,
  FolderOpen,
  GitDiff,
  GlobeSimple,
  Info,
  MagnifyingGlass,
  NotePencil,
  Pause,
  Play,
  Pulse,
  SlidersHorizontal,
  SquaresFour,
  Stack,
  StopCircle,
  Target,
  Tray,
  Warning,
  X,
  type IconProps as PhosphorProps,
} from '@phosphor-icons/react';

// 一级导航与空状态使用 Phosphor Duotone 柔和双色，通用功能控件使用轻量 Regular 线性

export interface IconProps {
  size?: number;
  className?: string;
  weight?: PhosphorProps['weight'];
}

const wrap = (Comp: React.ComponentType<PhosphorProps>, defaultWeight: PhosphorProps['weight'], defaultSize = 16) =>
  ({ size = defaultSize, weight = defaultWeight, className }: IconProps) => (
    <Comp size={size} weight={weight} className={className} aria-hidden="true" />
  );

// 一级导航与空状态（柔和双色）
export const IconInbox = wrap(Tray, 'duotone', 16);
export const IconOverview = wrap(SquaresFour, 'duotone', 16);
export const IconTarget = wrap(Target, 'duotone', 16);
export const IconActivity = wrap(Pulse, 'duotone', 16);
export const IconMemory = wrap(Stack, 'duotone', 16);
export const IconMetrics = wrap(ChartBar, 'duotone', 16);
export const IconSettings = wrap(SlidersHorizontal, 'duotone', 16);
export const IconMessage = wrap(ChatCircleText, 'duotone', 16);
export const IconGlobe = wrap(GlobeSimple, 'duotone', 16);

// 功能与反馈图标（柔和轻量）
export const IconClose = wrap(X, 'regular', 14);
export const IconSearch = wrap(MagnifyingGlass, 'regular', 14);
export const IconChevronDown = wrap(CaretDown, 'regular', 13);
export const IconChevronRight = wrap(CaretRight, 'regular', 13);
export const IconArrowLeft = wrap(ArrowLeft, 'regular', 14);
export const IconArrowUp = wrap(ArrowUp, 'bold', 13);
export const IconCheck = wrap(Check, 'bold', 13);
export const IconCheckCircle = wrap(CheckCircle, 'duotone', 16);
export const IconAlert = wrap(Warning, 'duotone', 16);
export const IconInfo = wrap(Info, 'duotone', 16);
export const IconStop = wrap(StopCircle, 'duotone', 15);
export const IconFolder = wrap(FolderOpen, 'duotone', 15);
export const IconDiff = wrap(GitDiff, 'duotone', 15);
export const IconCopy = wrap(Copy, 'regular', 13);
export const IconUndo = wrap(ArrowCounterClockwise, 'regular', 14);
export const IconNote = wrap(NotePencil, 'regular', 14);
export const IconExpand = wrap(ArrowsOutSimple, 'regular', 13);
export const IconRefresh = wrap(ArrowsClockwise, 'regular', 13);
export const IconPause = wrap(Pause, 'regular', 13);
export const IconPlay = wrap(Play, 'regular', 13);
