import type { PlayerSlot } from '@headball/shared';

interface PlayerLogoProps {
  slot: PlayerSlot;
  size?: number;
  className?: string;
}

/**
 * Custom procedural SVG LEGO minifigure crests for Messi (Slot 0, M10) and Ronaldo (Slot 1, CR7).
 * Built purely with SVG vectors (no image assets).
 */
export function PlayerLogo({ slot, size = 28, className = '' }: PlayerLogoProps) {
  if (slot === 0) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={`player-logo-svg ${className}`.trim()}
        aria-label="LEGO Messi M10 Logo"
      >
        <defs>
          <linearGradient id="m10-lego-bg" x1="6" y1="6" x2="58" y2="60" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#fbbf24" />
            <stop offset="100%" stopColor="#d97706" />
          </linearGradient>
        </defs>
        {/* Top LEGO brick stud */}
        <rect x="23" y="2" width="18" height="6" rx="2" fill="#fde047" stroke="#0f172a" strokeWidth="2.2" />
        {/* Badge frame */}
        <rect x="8" y="7" width="48" height="52" rx="10" fill="url(#m10-lego-bg)" stroke="#0f172a" strokeWidth="2.5" />
        {/* LEGO Messi head */}
        <rect x="21" y="14" width="22" height="19" rx="5" fill="#f3c6a5" stroke="#0f172a" strokeWidth="2" />
        {/* Brown sculpted LEGO hair */}
        <path d="M20 18C20 13.5 23.5 11 32 11C40.5 11 44 13.5 44 18V20H20V18Z" fill="#3e2723" stroke="#0f172a" strokeWidth="1.6" />
        {/* Trimmed beard */}
        <path d="M22 26H42V29C42 32 39 33 32 33C25 33 22 32 22 29V26Z" fill="#4e342e" />
        <rect x="27" y="27" width="10" height="4" rx="1.5" fill="#f3c6a5" />
        {/* LEGO Eyes */}
        <circle cx="27" cy="22.5" r="2" fill="#0f172a" />
        <circle cx="37" cy="22.5" r="2" fill="#0f172a" />
        {/* Neck + Argentina LEGO Trapezoid Torso */}
        <rect x="27" y="33" width="10" height="3" fill="#f3c6a5" />
        <path d="M18 35H46L50 56H14L18 35Z" fill="#f8fafc" stroke="#0f172a" strokeWidth="2" />
        <rect x="20" y="36" width="5" height="19" fill="#38bdf8" />
        <rect x="29.5" y="36" width="5" height="19" fill="#38bdf8" />
        <rect x="39" y="36" width="5" height="19" fill="#38bdf8" />
        <rect x="21" y="35" width="22" height="3" fill="#0f172a" />
        <text
          x="32"
          y="52"
          textAnchor="middle"
          fill="#0f172a"
          fontSize="12"
          fontWeight="900"
          fontFamily="system-ui, -apple-system, sans-serif"
        >
          10
        </text>
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`player-logo-svg ${className}`.trim()}
      aria-label="LEGO Ronaldo CR7 Logo"
    >
      <defs>
        <linearGradient id="cr7-lego-bg" x1="6" y1="6" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#b45309" />
        </linearGradient>
      </defs>
      {/* Top LEGO brick stud */}
      <rect x="23" y="2" width="18" height="6" rx="2" fill="#fde047" stroke="#0f172a" strokeWidth="2.2" />
      {/* Badge frame */}
      <rect x="8" y="7" width="48" height="52" rx="10" fill="url(#cr7-lego-bg)" stroke="#0f172a" strokeWidth="2.5" />
      {/* LEGO Ronaldo head */}
      <rect x="21" y="14" width="22" height="19" rx="5" fill="#e5b28a" stroke="#0f172a" strokeWidth="2" />
      {/* Sleek black LEGO hair with signature razor side-part line */}
      <path d="M20 18C20 12.5 24 10.5 32 10.5C40 10.5 44 13 44 18V20H20V18Z" fill="#171717" stroke="#0f172a" strokeWidth="1.6" />
      <line x1="23" y1="15.5" x2="36" y2="14" stroke="#e4e4e7" strokeWidth="1.3" strokeLinecap="round" />
      {/* LEGO Eyes + Brows */}
      <line x1="24" y1="19.5" x2="29" y2="20" stroke="#171717" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="35" y1="20" x2="40" y2="19.5" stroke="#171717" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="27" cy="23" r="2" fill="#0f172a" />
      <circle cx="37" cy="23" r="2" fill="#0f172a" />
      <line x1="28" y1="28.5" x2="36" y2="28" stroke="#0f172a" strokeWidth="1.6" strokeLinecap="round" />
      {/* Neck + Portugal Crimson & Green LEGO Trapezoid Torso */}
      <rect x="27" y="33" width="10" height="3" fill="#e5b28a" />
      <path d="M18 35H46L50 56H14L18 35Z" fill="#dc2626" stroke="#0f172a" strokeWidth="2" />
      <path d="M15 55L47 39L49 55H15Z" fill="#15803d" />
      <rect x="21" y="35" width="22" height="3" fill="#7f1d1d" />
      <text
        x="32"
        y="52"
        textAnchor="middle"
        fill="#fef08a"
        fontSize="12"
        fontWeight="900"
        fontFamily="system-ui, -apple-system, sans-serif"
      >
        7
      </text>
    </svg>
  );
}

/**
 * Pure inline SVG recreation of the side-by-side Messi (Argentina #10) & Ronaldo (Portugal)
 * golden backdrop composition rendered as bespoke LEGO Minifigures (zero external images).
 */
export function LegoRivalryPoster() {
  return (
    <div className="lego-poster-wrap" aria-label="LEGO Messi vs LEGO Ronaldo Rivalry Illustration">
      <svg
        viewBox="0 0 460 206"
        className="lego-poster-svg"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
      >
        <defs>
          <linearGradient id="poster-gold-bg" x1="0" y1="0" x2="460" y2="206" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#f59e0b" />
            <stop offset="50%" stopColor="#fbbf24" />
            <stop offset="100%" stopColor="#d97706" />
          </linearGradient>
          <linearGradient id="plastic-shine" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.34" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* Golden backdrop matching reference composition + subtle LEGO stud pattern */}
        <rect x="2" y="2" width="456" height="202" rx="16" fill="url(#poster-gold-bg)" stroke="#fde047" strokeWidth="2.5" />
        <g fill="#f59e0b" opacity="0.45">
          <circle cx="38" cy="28" r="10" />
          <circle cx="88" cy="28" r="10" />
          <circle cx="372" cy="28" r="10" />
          <circle cx="422" cy="28" r="10" />
          <circle cx="38" cy="176" r="10" />
          <circle cx="422" cy="176" r="10" />
        </g>

        {/* Soft floor shadows */}
        <ellipse cx="145" cy="174" rx="52" ry="7" fill="#78350f" opacity="0.28" />
        <ellipse cx="315" cy="174" rx="56" ry="7" fill="#78350f" opacity="0.3" />

        {/* === LEFT: LEGO MESSI (Argentina White & Sky-Blue #10, Brown Beard, Black Stripes) === */}
        <g transform="translate(145, 13)">
          {/* Top LEGO Stud */}
          <rect x="-13" y="0" width="26" height="10" rx="3" fill="#fde047" stroke="#0f172a" strokeWidth="2.4" />
          {/* Sculpted Brown LEGO Hair */}
          <path d="M-30 22C-30 10 -20 6 0 6C20 6 30 10 30 22V29H-30V22Z" fill="#3e2723" stroke="#0f172a" strokeWidth="2.5" />
          <path d="M-16 10C-4 2 14 4 23 13" stroke="#5d4037" strokeWidth="3" strokeLinecap="round" fill="none" />
          {/* Cylindrical LEGO Head */}
          <rect x="-28" y="21" width="56" height="47" rx="12" fill="#f3c6a5" stroke="#0f172a" strokeWidth="2.5" />
          <rect x="-23" y="25" width="9" height="39" rx="4" fill="url(#plastic-shine)" />
          {/* Printed LEGO Messi Beard & Mustache */}
          <path d="M-26 49H26V57C26 64 17 67 0 67C-17 67 -26 64 -26 57V49Z" fill="#4e342e" />
          <rect x="-11" y="51" width="22" height="11" rx="4" fill="#f3c6a5" />
          <rect x="-10" y="48.5" width="20" height="4.5" rx="2" fill="#4e342e" />
          <path d="M-7 56.5H7" stroke="#0f172a" strokeWidth="2.4" strokeLinecap="round" />
          {/* Printed Brows & LEGO Eyes */}
          <path d="M-18 35L-7 36" stroke="#3e2723" strokeWidth="2.8" strokeLinecap="round" />
          <path d="M7 36L18 35" stroke="#3e2723" strokeWidth="2.8" strokeLinecap="round" />
          <circle cx="-12" cy="41.5" r="4.3" fill="#0f172a" />
          <circle cx="12" cy="41.5" r="4.3" fill="#0f172a" />
          <circle cx="-10.8" cy="40" r="1.6" fill="#ffffff" />
          <circle cx="13.2" cy="40" r="1.6" fill="#ffffff" />
          {/* Cylindrical Neck */}
          <rect x="-11" y="68" width="22" height="8" fill="#f3c6a5" stroke="#0f172a" strokeWidth="2.2" />

          {/* Left Arm + Black Sleeve Stripes + LEGO C-Claw Hand */}
          <path d="M-36 79L-53 112L-41 118L-27 89Z" fill="#f8fafc" stroke="#0f172a" strokeWidth="2.4" />
          <path d="M-35 81L-45 100" stroke="#0f172a" strokeWidth="3.2" strokeLinecap="round" />
          <rect x="-53" y="110" width="12" height="15" rx="4" transform="rotate(24 -47 117)" fill="#f3c6a5" stroke="#0f172a" strokeWidth="2.2" />
          <path d="M-54 126A7 7 0 1 0 -41 128" stroke="#f3c6a5" strokeWidth="5.5" strokeLinecap="round" fill="none" />
          <path d="M-54 126A7 7 0 1 0 -41 128" stroke="#0f172a" strokeWidth="1.8" strokeLinecap="round" fill="none" />

          {/* Right Arm */}
          <path d="M36 79L53 112L41 118L27 89Z" fill="#f8fafc" stroke="#0f172a" strokeWidth="2.4" />
          <path d="M35 81L45 100" stroke="#0f172a" strokeWidth="3.2" strokeLinecap="round" />
          <rect x="41" y="110" width="12" height="15" rx="4" transform="rotate(-24 47 117)" fill="#f3c6a5" stroke="#0f172a" strokeWidth="2.2" />
          <path d="M41 128A7 7 0 1 0 54 126" stroke="#f3c6a5" strokeWidth="5.5" strokeLinecap="round" fill="none" />
          <path d="M41 128A7 7 0 1 0 54 126" stroke="#0f172a" strokeWidth="1.8" strokeLinecap="round" fill="none" />

          {/* Classic LEGO Trapezoid Argentina Torso */}
          <path d="M-29 74H29L39 144H-39L-29 74Z" fill="#f8fafc" stroke="#0f172a" strokeWidth="2.6" />
          <path d="M-25 75H-13V143H-28L-25 75Z" fill="#38bdf8" />
          <rect x="-6" y="75" width="12" height="68" fill="#38bdf8" />
          <path d="M13 75H25L28 143H13V75Z" fill="#38bdf8" />
          {/* Black crewneck & shoulder stripe details */}
          <path d="M-16 74C-10 81 10 81 16 74" stroke="#0f172a" strokeWidth="4.5" fill="none" />
          {/* Chest logos + bold 10 */}
          <path d="M-20 96L-12 96L-16 90Z" fill="#0f172a" />
          <rect x="11" y="88" width="10" height="12" rx="3" fill="#fde047" stroke="#0f172a" strokeWidth="1.5" />
          <text x="0" y="131" textAnchor="middle" fill="#0f172a" fontSize="29" fontWeight="900" fontFamily="system-ui, sans-serif">
            10
          </text>
          {/* Hip bar */}
          <rect x="-37" y="144" width="74" height="14" rx="3" fill="#0f172a" stroke="#0f172a" strokeWidth="2" />
        </g>

        {/* Center VS Badge */}
        <g transform="translate(230, 108)">
          <circle cx="0" cy="0" r="18" fill="#0f172a" stroke="#fde047" strokeWidth="2.5" />
          <text x="0" y="5" textAnchor="middle" fill="#fde047" fontSize="13" fontWeight="900" fontFamily="system-ui, sans-serif">
            VS
          </text>
        </g>

        {/* === RIGHT: LEGO RONALDO (Portugal Crimson & Green Kit, Crossed Arms, Razor Side-Part Hair) === */}
        <g transform="translate(315, 14)">
          {/* Top LEGO Stud */}
          <rect x="-13" y="0" width="26" height="10" rx="3" fill="#fde047" stroke="#0f172a" strokeWidth="2.4" />
          {/* Sleek Black LEGO Hairpiece with Diagonal Side-Part Groove */}
          <path d="M-30 22C-30 9 -19 5 0 5C19 5 30 10 30 22V28H-30V22Z" fill="#171717" stroke="#0f172a" strokeWidth="2.5" />
          <line x1="-22" y1="16" x2="10" y2="12" stroke="#e4e4e7" strokeWidth="2.2" strokeLinecap="round" />
          {/* Cylindrical LEGO Head */}
          <rect x="-28" y="21" width="56" height="47" rx="12" fill="#e5b28a" stroke="#0f172a" strokeWidth="2.5" />
          <rect x="-23" y="25" width="9" height="39" rx="4" fill="url(#plastic-shine)" />
          {/* Focused Sharp Brows, Clean-Shaven Jaw & Glossy LEGO Eyes */}
          <path d="M-19 36L-7 34" stroke="#171717" strokeWidth="3.1" strokeLinecap="round" />
          <path d="M7 34L19 36" stroke="#171717" strokeWidth="3.1" strokeLinecap="round" />
          <circle cx="-12" cy="42" r="4.3" fill="#0f172a" />
          <circle cx="12" cy="42" r="4.3" fill="#0f172a" />
          <circle cx="-10.8" cy="40.5" r="1.6" fill="#ffffff" />
          <circle cx="13.2" cy="40.5" r="1.6" fill="#ffffff" />
          <path d="M-8 56L8 55" stroke="#0f172a" strokeWidth="2.5" strokeLinecap="round" />
          {/* Cylindrical Neck */}
          <rect x="-11" y="68" width="22" height="8" fill="#e5b28a" stroke="#0f172a" strokeWidth="2.2" />

          {/* Classic LEGO Trapezoid Portugal Torso (Crimson Red + Diagonal Emerald Green Sash) */}
          <path d="M-29 74H29L39 144H-39L-29 74Z" fill="#dc2626" stroke="#0f172a" strokeWidth="2.6" />
          <path d="M-36 143L33 88L38 143H-36Z" fill="#15803d" />
          <path d="M-29 74H29L39 144H-39L-29 74Z" fill="none" stroke="#0f172a" strokeWidth="2.6" />
          {/* Crew neck + Gold Swoosh + Portugal Crest */}
          <path d="M-16 74C-10 81 10 81 16 74" stroke="#7f1d1d" strokeWidth="4.5" fill="none" />
          <path d="M-21 95L-11 91L-17 98Z" fill="#fde047" />
          <rect x="9" y="88" width="11" height="13" rx="3" fill="#f8fafc" stroke="#15803d" strokeWidth="1.8" />
          <circle cx="14.5" cy="94.5" r="2.6" fill="#dc2626" />

          {/* Ronaldo's Signature Crossed-Arms Pose with LEGO Sleeves & C-Hands */}
          <path d="M-31 79L-48 112L-33 119L-21 92Z" fill="#dc2626" stroke="#0f172a" strokeWidth="2.3" />
          <path d="M-46 108L-34 114" stroke="#15803d" strokeWidth="4" />
          <path d="M31 79L48 112L33 119L21 92Z" fill="#dc2626" stroke="#0f172a" strokeWidth="2.3" />
          <path d="M34 114L46 108" stroke="#15803d" strokeWidth="4" />
          {/* Folded LEGO Forearms across chest */}
          <rect x="-38" y="114" width="48" height="13" rx="6" fill="#e5b28a" stroke="#0f172a" strokeWidth="2.3" />
          <rect x="-12" y="121" width="50" height="13" rx="6" fill="#e5b28a" stroke="#0f172a" strokeWidth="2.3" />
          <circle cx="-36" cy="121" r="4.5" fill="#e5b28a" stroke="#0f172a" strokeWidth="2" />
          <circle cx="36" cy="127" r="4.5" fill="#e5b28a" stroke="#0f172a" strokeWidth="2" />
          {/* Hip bar */}
          <rect x="-37" y="144" width="74" height="14" rx="3" fill="#7f1d1d" stroke="#0f172a" strokeWidth="2" />
        </g>

        {/* Bottom Caption Labels */}
        <g fontFamily="system-ui, -apple-system, sans-serif" fontWeight="900" fontSize="10.5">
          <rect x="90" y="180" width="110" height="18" rx="9" fill="#0f172a" stroke="#38bdf8" strokeWidth="1.5" />
          <text x="145" y="192.5" textAnchor="middle" fill="#bae6fd">
            LEGO MESSI #10
          </text>
          <rect x="258" y="180" width="114" height="18" rx="9" fill="#0f172a" stroke="#f87171" strokeWidth="1.5" />
          <text x="315" y="192.5" textAnchor="middle" fill="#fecaca">
            LEGO RONALDO #7
          </text>
        </g>
      </svg>
    </div>
  );
}
