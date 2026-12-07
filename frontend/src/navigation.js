// Page addresses (#173). Each top-level page has its own hash, so the browser's Back and Forward buttons move
// between pages and a refresh stays on the same page. A hash (not a path) needs no server routes: the proxy
// keeps serving index.html for every address, as before.
// The checkout flow (sign-in, waiting room, checkout, result) has no address on purpose: Back must never drop a
// user's place in line or their hold.

export const PAGES = ['home', 'events', 'profile', 'admin']

/**
 * '#/events' -> 'events'; '' or '#/' -> 'home'. Any other hash is an in-page anchor, and those only exist on the
 * home page ('#how-it-works-title'), so it means home too: Back onto that anchor shows the home page again.
 */
export function pageFromHash(hash) {
  const name = String(hash ?? '').replace(/^#\/?/, '')
  return PAGES.includes(name) ? name : 'home'
}

/** 'home' -> '#/', 'events' -> '#/events'. */
export function hashFor(page) {
  return page === 'home' ? '#/' : `#/${page}`
}
