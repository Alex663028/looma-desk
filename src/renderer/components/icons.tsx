// Rail icons, drawn as inline SVG so they inherit the theme's text colour.
//
// The rail used to mark every pane with the same dot, which made the collapsed
// rail unreadable: eleven identical dots. Each pane now has a distinct glyph,
// the way an IDE activity bar works, so the icon rail can stay narrow.
import React from 'react';

const PATHS: Record<string, React.ReactNode> = {
  conversations: (
    <>
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M8 9h8M8 12.5h5" />
    </>
  ),
  agents: (
    <>
      <rect x="5" y="8" width="14" height="10" rx="2" />
      <path d="M12 8V4M8.5 13h.01M15.5 13h.01" />
    </>
  ),
  tasks: (
    <>
      <path d="M5 6l2 2 4-4M5 13l2 2 4-4" />
      <path d="M14 6h6M14 13h6M5 20h15" />
    </>
  ),
  store: (
    <>
      <path d="M4 7l1.5-3h13L20 7M4 7v13h16V7M4 7h16M9 20v-6h6v6" />
    </>
  ),
  models: (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
    </>
  ),
  skills: (
    <>
      <path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5z" />
    </>
  ),
  memory: (
    <>
      <path d="M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3z" />
      <path d="M5 17a3 3 0 013-3h11" />
    </>
  ),
  mcp: (
    <>
      <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0zM12 17v4" />
    </>
  ),
  remote: (
    <>
      <rect x="7" y="2.5" width="10" height="19" rx="2" />
      <path d="M11 18.5h2" />
    </>
  ),
  usage: (
    <>
      <path d="M4 20V10M10 20V4M16 20v-8M22 20H2" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </>
  ),
  commands: (
    <>
      <path d="M9 6a3 3 0 10-3 3v6a3 3 0 103 3M15 6a3 3 0 113 3v6a3 3 0 11-3 3M9 9h6M9 15h6" />
    </>
  ),
  collapse: (
    <>
      <path d="M14 5l-7 7 7 7M20 5l-7 7 7 7" />
    </>
  ),
  menu: (
    <>
      <path d="M5 7h14M5 12h14M5 17h14" />
    </>
  ),
};

export function RailIcon({ name }: { name: string }): React.ReactElement {
  return (
    <svg
      className="rail__icon"
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name] ?? <circle cx="12" cy="12" r="4" />}
    </svg>
  );
}
