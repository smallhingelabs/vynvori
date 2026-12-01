// Loading state for the server-rendered (dynamic) routes only. It is deliberately not at the app root: React 19.2 streams a
// Suspense fallback first for any page larger than its 12.8 KB progressive chunk, so a root loading.tsx made the static home
// page paint this fallback and then shift the whole page when its content was revealed (CLS 0.56 on a 390 px phone).
export function RouteLoading() {
  return <section className="atelier" role="status" aria-live="polite"><p className="eyebrow">VYNVORI / ATELIER</p><h1>OPENING THE ATELIER.</h1><p>Loading the requested page.</p></section>;
}
