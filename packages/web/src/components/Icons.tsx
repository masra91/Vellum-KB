import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

const baseProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 20 20',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  'aria-hidden': true as const,
});

export const IconHome: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M3 9.5 10 3.5l7 6" />
    <path d="M5 8.5V16a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8.5" />
  </svg>
);

export const IconGraph: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="5" cy="6" r="2.2" />
    <circle cx="15" cy="5.5" r="2.2" />
    <circle cx="10" cy="14.5" r="2.4" />
    <path d="M6.9 7.2 8.7 12.4M13.4 7.1l-2.1 5.3M7.2 5.9l5.6-.3" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="8.8" cy="8.8" r="5.3" />
    <path d="m12.8 12.8 3.7 3.7" />
  </svg>
);

export const IconSources: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M5 3.5h7l3.5 3.5V16a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
    <path d="M12 3.5V7h3.5M7 10.2h6M7 13.2h4.2" />
  </svg>
);

export const IconClaims: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="3.5" y="4" width="13" height="12" rx="2" />
    <path d="M6.5 8h7M6.5 11.5h4.5" />
  </svg>
);

export const IconReview: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 3.2 16.8 15.5H3.2L10 3.2Z" />
    <path d="M10 8v3.3M10 13.4h.01" />
  </svg>
);

export const IconQueue: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <rect x="3.2" y="4" width="13.6" height="3.2" rx="1" />
    <rect x="3.2" y="8.4" width="13.6" height="3.2" rx="1" />
    <rect x="3.2" y="12.8" width="9.5" height="3.2" rx="1" />
  </svg>
);

export const IconAudit: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 2.8 15.8 5.2v4.6c0 3.5-2.5 6-5.8 7.4-3.3-1.4-5.8-3.9-5.8-7.4V5.2L10 2.8Z" />
    <path d="m7.5 10.1 1.7 1.7 3.4-3.6" />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 4v12M4 10h12" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M5 5l10 10M15 5 5 15" />
  </svg>
);

export const IconSun: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <circle cx="10" cy="10" r="3.4" />
    <path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M15.3 4.7 14 6M6 14l-1.3 1.3" />
  </svg>
);

export const IconMoon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M15.6 12.2A6.2 6.2 0 0 1 7.8 4.4a6.2 6.2 0 1 0 7.8 7.8Z" />
  </svg>
);

export const IconChevronDown: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="m5.5 7.5 4.5 4.5 4.5-4.5" />
  </svg>
);

export const IconArrowRight: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M4.5 10h11M11 5.5 15.5 10 11 14.5" />
  </svg>
);

export const IconMenu: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 2.8 15.8 5.2v4.6c0 3.5-2.5 6-5.8 7.4-3.3-1.4-5.8-3.9-5.8-7.4V5.2L10 2.8Z" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M16 10a6 6 0 1 1-1.6-4.1M16 4.2v2.9h-2.9" />
  </svg>
);

export const IconMicrosoft: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" className={className} aria-hidden="true">
    <rect x="2" y="2" width="7.2" height="7.2" fill="#f25022" rx="1" />
    <rect x="10.8" y="2" width="7.2" height="7.2" fill="#7fba00" rx="1" />
    <rect x="2" y="10.8" width="7.2" height="7.2" fill="#00a4ef" rx="1" />
    <rect x="10.8" y="10.8" width="7.2" height="7.2" fill="#ffb900" rx="1" />
  </svg>
);

export const IconGoogle: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path
      d="M17.2 10.2c0-.6-.1-1.1-.2-1.6H10v3h4c-.2 1-.7 1.8-1.6 2.4v2h2.6c1.5-1.4 2.2-3.4 2.2-5.8Z"
      fill="#4285F4"
    />
    <path
      d="M10 17.5c2 0 3.7-.7 5-1.9l-2.6-2c-.7.5-1.5.7-2.4.7-1.9 0-3.5-1.3-4.1-3H3.2v2.1c1.3 2.5 3.8 4.1 6.8 4.1Z"
      fill="#34A853"
    />
    <path
      d="M5.9 11.3c-.1-.4-.2-.9-.2-1.3s.1-.9.2-1.3V6.6H3.2A7.5 7.5 0 0 0 2.5 10c0 1.2.3 2.3.7 3.4l2.7-2.1Z"
      fill="#FBBC05"
    />
    <path
      d="M10 5.7c1.1 0 2.1.4 2.8 1.1l2.1-2.1A7.4 7.4 0 0 0 10 2.5c-3 0-5.5 1.6-6.8 4.1l2.7 2.1c.6-1.7 2.2-3 4.1-3Z"
      fill="#EA4335"
    />
  </svg>
);

export const IconApple: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="currentColor" className={className} aria-hidden="true">
    <path d="M13.5 10.4c0-1.9 1.6-2.9 1.7-3-.9-1.4-2.4-1.6-2.9-1.6-1.2-.1-2.4.7-3 .7-.6 0-1.6-.7-2.6-.7-1.3 0-2.6.8-3.3 2-1.4 2.4-.4 6 1 8 .7 1 1.5 2.1 2.5 2 1 0 1.4-.7 2.7-.7 1.2 0 1.6.7 2.7.6 1.1 0 1.8-1 2.4-2 .8-1.1 1.1-2.2 1.1-2.3 0 0-2.3-.9-2.3-3ZM11.5 4.7c.6-.7 1-1.7.9-2.7-.8 0-1.8.6-2.4 1.3-.5.6-1 1.6-.9 2.6.9.1 1.8-.5 2.4-1.2Z" />
  </svg>
);

export const IconUpload: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 12V3m-4 4 4-4 4 4M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ size = 17, className }) => (
  <svg {...baseProps(size, className)}>
    <path d="M10 3v9m-4-4 4 4 4-4M3 12v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" />
  </svg>
);
