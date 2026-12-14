/**
 * True only in the additional user's bundle (`vite build --mode member`). There the screens leave out everything that
 * server does not have: settings, accounts, scans, rules, links, uploads, exports and deletion. This is only so that
 * no dead buttons show. What is allowed is decided by the server (apps/api/src/member/server.ts).
 */
declare const __MEMBER__: boolean;
export const MEMBER: boolean = typeof __MEMBER__ !== 'undefined' && __MEMBER__;
