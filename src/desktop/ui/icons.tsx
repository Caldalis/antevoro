import type { SVGProps } from 'react';

// 统一 16x16、1.5px 描边的极简线性图标，克制地为导航和常用动作提供视觉锚点

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'width' | 'height'> {
  size?: number;
}

function Svg({ size = 15, className, children, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className} {...rest}>
      {children}
    </svg>
  );
}

export const IconInbox = (p: IconProps) => (
  <Svg {...p}><path d="M2.5 9.2 4 3.5h8l1.5 5.7" /><path d="M2.5 9.2V12a1.5 1.5 0 0 0 1.5 1.5h8A1.5 1.5 0 0 0 13.5 12V9.2h-3.1l-.8 1.5H6.4l-.8-1.5H2.5Z" /></Svg>
);

export const IconOverview = (p: IconProps) => (
  <Svg {...p}><rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2" /><rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2" /><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2" /><rect x="9" y="9" width="4.75" height="4.75" rx="1.2" /></Svg>
);

export const IconTarget = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><circle cx="8" cy="8" r="3" /><circle cx="8" cy="8" r="0.7" fill="currentColor" stroke="none" /></Svg>
);

export const IconActivity = (p: IconProps) => (
  <Svg {...p}><path d="M1.75 8.5h2.5l1.6-4.2 2.4 7.4 1.7-4.7 1.3 1.5h3" /></Svg>
);

export const IconMemory = (p: IconProps) => (
  <Svg {...p}><path d="M2.5 4.5 8 2.25 13.5 4.5 8 6.75 2.5 4.5Z" /><path d="M2.5 8 8 10.25 13.5 8" /><path d="M2.5 11.5 8 13.75 13.5 11.5" /></Svg>
);

export const IconMetrics = (p: IconProps) => (
  <Svg {...p}><path d="M3.25 13V8.5" /><path d="M8 13V3.25" /><path d="M12.75 13V6" /></Svg>
);

export const IconSettings = (p: IconProps) => (
  <Svg {...p}><path d="M2.25 4.5h3.5M8.75 4.5h5" /><circle cx="7.25" cy="4.5" r="1.5" /><path d="M2.25 11.5h5.5M10.75 11.5h3" /><circle cx="9.25" cy="11.5" r="1.5" /></Svg>
);

export const IconMessage = (p: IconProps) => (
  <Svg {...p}><path d="M3 3.25h10a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25H6.5L3.25 14v-2.25H3A1.25 1.25 0 0 1 1.75 10.5v-6A1.25 1.25 0 0 1 3 3.25Z" /></Svg>
);

export const IconClose = (p: IconProps) => (
  <Svg {...p}><path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" /></Svg>
);

export const IconSearch = (p: IconProps) => (
  <Svg {...p}><circle cx="7.25" cy="7.25" r="4.5" /><path d="m10.6 10.6 3.15 3.15" /></Svg>
);

export const IconChevronDown = (p: IconProps) => (
  <Svg {...p}><path d="m4.25 6.25 3.75 3.75 3.75-3.75" /></Svg>
);

export const IconChevronRight = (p: IconProps) => (
  <Svg {...p}><path d="m6.25 4.25 3.75 3.75-3.75 3.75" /></Svg>
);

export const IconArrowLeft = (p: IconProps) => (
  <Svg {...p}><path d="M12.75 8H3.5M7 4.25 3.25 8 7 11.75" /></Svg>
);

export const IconArrowUp = (p: IconProps) => (
  <Svg {...p}><path d="M8 12.75V3.5M4.25 7 8 3.25 11.75 7" /></Svg>
);

export const IconCheck = (p: IconProps) => (
  <Svg {...p}><path d="m3.25 8.5 3 3 6.5-7" /></Svg>
);

export const IconCheckCircle = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><path d="m5.5 8.2 1.7 1.7 3.4-3.6" /></Svg>
);

export const IconAlert = (p: IconProps) => (
  <Svg {...p}><path d="M7.15 2.9a1 1 0 0 1 1.7 0l5.05 8.85a1 1 0 0 1-.86 1.5H2.96a1 1 0 0 1-.86-1.5L7.15 2.9Z" /><path d="M8 6.25v3" /><circle cx="8" cy="11.2" r="0.65" fill="currentColor" stroke="none" /></Svg>
);

export const IconInfo = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><path d="M8 7.5v3.25" /><circle cx="8" cy="5.3" r="0.65" fill="currentColor" stroke="none" /></Svg>
);

export const IconStop = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><rect x="5.75" y="5.75" width="4.5" height="4.5" rx="0.8" fill="currentColor" stroke="none" /></Svg>
);

export const IconFolder = (p: IconProps) => (
  <Svg {...p}><path d="M2.25 4.25a1.25 1.25 0 0 1 1.25-1.25h3l1.3 1.5h4.7a1.25 1.25 0 0 1 1.25 1.25v6a1.25 1.25 0 0 1-1.25 1.25h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5Z" /></Svg>
);

export const IconDiff = (p: IconProps) => (
  <Svg {...p}><rect x="2.75" y="2.25" width="10.5" height="11.5" rx="1.5" /><path d="M5.75 6h4.5M8 4.25v3.5M5.75 10.5h4.5" /></Svg>
);

export const IconCopy = (p: IconProps) => (
  <Svg {...p}><rect x="5.25" y="5.25" width="8" height="8" rx="1.25" /><path d="M10.75 5.25V4a1.25 1.25 0 0 0-1.25-1.25H4A1.25 1.25 0 0 0 2.75 4v5.5A1.25 1.25 0 0 0 4 10.75h1.25" /></Svg>
);

export const IconUndo = (p: IconProps) => (
  <Svg {...p}><path d="M4.25 6.25H9.5a3.25 3.25 0 1 1 0 6.5H7.25" /><path d="M6.5 3.75 3.75 6.25 6.5 8.75" /></Svg>
);

export const IconNote = (p: IconProps) => (
  <Svg {...p}><path d="m11.1 2.7 2.2 2.2-6.8 6.8-2.9.7.7-2.9 6.8-6.8Z" /></Svg>
);

export const IconExpand = (p: IconProps) => (
  <Svg {...p}><path d="M9.5 2.75h3.75V6.5M13.25 2.75 9 7M6.5 13.25H2.75V9.5M2.75 13.25 7 9" /></Svg>
);

export const IconGlobe = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><ellipse cx="8" cy="8" rx="2.6" ry="5.75" /><path d="M2.5 8h11" /></Svg>
);

export const IconEye = (p: IconProps) => (
  <Svg {...p}><path d="M1.75 8s2.3-4 6.25-4 6.25 4 6.25 4-2.3 4-6.25 4-6.25-4-6.25-4Z" /><circle cx="8" cy="8" r="1.75" /></Svg>
);

export const IconShield = (p: IconProps) => (
  <Svg {...p}><path d="M8 2.25 13 4.2v3.7c0 2.95-2.1 5.05-5 5.85-2.9-.8-5-2.9-5-5.85V4.2L8 2.25Z" /></Svg>
);

export const IconKey = (p: IconProps) => (
  <Svg {...p}><circle cx="5.5" cy="8" r="2.75" /><path d="M8.25 8h5.5M11.5 8v2.25M13.75 8v1.75" /></Svg>
);

export const IconClock = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><path d="M8 4.75V8l2.25 1.5" /></Svg>
);

export const IconBell = (p: IconProps) => (
  <Svg {...p}><path d="M4.25 10.75h7.5l-.9-1.5V6.75a2.85 2.85 0 0 0-5.7 0v2.5l-.9 1.5Z" /><path d="M6.75 12.75a1.35 1.35 0 0 0 2.5 0" /></Svg>
);

export const IconPalette = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><circle cx="6.2" cy="6.2" r="0.7" fill="currentColor" stroke="none" /><circle cx="9.8" cy="6.2" r="0.7" fill="currentColor" stroke="none" /><circle cx="6" cy="9.5" r="0.7" fill="currentColor" stroke="none" /></Svg>
);

export const IconCpu = (p: IconProps) => (
  <Svg {...p}><rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.25" /><path d="M6.25 2v2.25M9.75 2v2.25M6.25 11.75V14M9.75 11.75V14M2 6.25h2.25M2 9.75h2.25M11.75 6.25H14M11.75 9.75H14" /></Svg>
);

export const IconPower = (p: IconProps) => (
  <Svg {...p}><path d="M8 2.5v4.75" /><path d="M5 4.25a4.75 4.75 0 1 0 6 0" /></Svg>
);

export const IconCompass = (p: IconProps) => (
  <Svg {...p}><circle cx="8" cy="8" r="5.75" /><path d="m10.3 5.7-1.45 3.15-3.15 1.45 1.45-3.15 3.15-1.45Z" /></Svg>
);

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}><path d="M13 8a5 5 0 1 1-1.35-3.4" /><path d="M13 2.75v2.75h-2.75" /></Svg>
);

export const IconPause = (p: IconProps) => (
  <Svg {...p}><path d="M5.75 3.75v8.5M10.25 3.75v8.5" /></Svg>
);

export const IconPlay = (p: IconProps) => (
  <Svg {...p}><path d="M5.25 3.5 12.25 8l-7 4.5V3.5Z" /></Svg>
);
