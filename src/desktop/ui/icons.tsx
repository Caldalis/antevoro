import {
  ArrowLeft,
  CaretDown,
  CaretRight,
  Check,
  CheckCircle,
  Copy,
  Info,
  MagnifyingGlass,
  Warning,
  X,
  type IconProps as PhosphorProps,
} from '@phosphor-icons/react';

// 仅保留通用基础功能符号（关闭、展开、搜索、勾选、返回与状态标识），导航与选项保持纯文字排版

export interface IconProps {
  size?: number;
  className?: string;
  weight?: PhosphorProps['weight'];
}

const wrap = (Comp: React.ComponentType<PhosphorProps>, defaultWeight: PhosphorProps['weight'], defaultSize = 14) =>
  ({ size = defaultSize, weight = defaultWeight, className }: IconProps) => (
    <Comp size={size} weight={weight} className={className} aria-hidden="true" />
  );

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
