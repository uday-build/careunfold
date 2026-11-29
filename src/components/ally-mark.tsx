export function AllyMark({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      <rect className="ally-bubble-mint" x="2.2" y="2.6" width="16.6" height="12.6" rx="6.3" />
      <path className="ally-bubble-mint" d="M6.4 15.1 3.2 21.8 11.6 16.4Z" />
      <rect className="ally-bubble-gap" x="11.2" y="11.6" width="18.6" height="14.4" rx="7.2" />
      <path className="ally-bubble-gap" d="M24.6 25.6 30.4 32.6 20 26.6Z" />
      <rect className="ally-bubble-teal" x="12.6" y="13" width="16.2" height="12.4" rx="6.2" />
      <path className="ally-bubble-teal" d="M25.2 25.2 29.6 31.4 21.2 25.8Z" />
    </svg>
  );
}
