import type { SiteIdentity } from "./site";

/** The identity this bundle was built for. Only its own data is in the bundle. */
export const buildSite: SiteIdentity = __QNS_SITE__;
