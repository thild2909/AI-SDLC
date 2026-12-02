# Console UI redesign — Claude-style ("Paper")

Date: 2026-12-02 · Scope: `apps/console` · Status: approved (user chose style B "Claude", sidebar B, theme toggle)

## Goal
Replace the "Instrument" look (steel greys, dark navy rail, cobalt accent) with a warm, editorial look similar to
claude.ai (also borrowing ChatGPT/Lovable conventions: light sidebar with Recents, centred composer, generous radius).
Behaviour, routes, RBAC and data flows do not change.

## Approach
Token-first. Nearly every page colours through tokens (`zinc-*`, `brand-*`, `sky-*`, `ink`, `canvas`, `page`, `line`…),
so redefining tokens in `app/globals.css` restyles ~40 pages at once. The shell, home, workspace and login get
structural rework.

## 1. Design system (`app/globals.css`)
- Neutrals: `zinc-*` remapped to a warm paper/charcoal scale (50 `#faf9f5` … 950 `#1f1e1d`).
- Accent: `brand-*` = Claude clay (500 `#d97757`, 600 `#c6613f`). `sky-*` (info) = muted blue.
  Status colours (amber/emerald/red) unchanged.
- Surfaces light: page `#faf9f5`, sidebar `#f5f4ed`, canvas `#fff`, line `#e8e6dc`, bubble `#f0eee6`, ink `#1f1e1d`.
  Dark: page `#262624`, sidebar `#1f1e1d`, canvas `#30302e`, line `#3e3d39`, bubble `#1a1918`.
- Type: serif display stack (`ui-serif, "Iowan Old Style", Charter, "Source Serif 4", Georgia, Cambria, serif`) for
  `h1`, greetings and assistant replies; system sans for UI; mono unchanged.
- Shape: controls 8–10px, panels 16px, composer 24px; soft shadows, hairline warm borders.
- Primary button = dark ink (cream in dark mode); send button = clay.

## 2. Theme (light / dark / system)
- Tailwind `dark:` becomes class-based: `@custom-variant dark (&:where(.dark, .dark *))`. All
  `@media (prefers-color-scheme: dark)` blocks in CSS become `.dark` selectors.
- `lib/theme.ts`: preference stored in `localStorage['msn.theme']` (`light|dark|system`, default `system`).
- Inline script in `<head>` applies `.dark` before paint (no flash); `system` follows `matchMedia` live.
- Toggle (3 segments) in the account menu.

## 3. Shell (`components/nav.tsx`, `lib/nav.ts`, `components/user-menu.tsx`)
- Light sidebar (260px, collapsible to 60px icons; drawer below md).
- Order: brand ✻ · New task · primary links (Overview, AI Workspace, Inbox, Projects, Work items) · collapsible groups
  "Engineering" and "AI Operations" (open state in localStorage; a group auto-opens when it holds the current page) ·
  Recents (workspace conversations) · account footer.
- Administration and Settings move out of the sidebar groups into the account menu (still RBAC-filtered).
- Recents read the same localStorage store as the workspace (`msn.workspace.threads.v2:<owner>`); the store emits a
  `msn:threads` window event on every save so the sidebar stays live. Deleting from Recents sends `msn:thread-remove`
  (handled by the workspace when mounted) and also rewrites storage.
- `RootLayout` passes `owner` (tenant:principal) to the shell.

## 4. Screens
- Home: serif greeting with ✻ mark, large composer, chips; pulse/AI-activity cards below.
- Workspace: inner "Conversations" column removed (Recents replaces it; "Work in flight" moves to the right panel's
  Context tab). User messages in a cream bubble on the right; assistant replies bubble-less, serif 16px. Header is
  borderless. `?t=` changes re-select the thread so Recents links work while on the page.
- Login: centred card on paper with serif greeting.
- Data pages inherit tokens; tables/tabs/pills/cards restyled through component classes.

## 5. Verification
`pnpm --filter @msn/console typecheck`, `vitest run`, `next build`; manual screenshots of home, workspace, a list
page and login in light and dark.
