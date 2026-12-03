/** A session pins identity, never expiring logo URLs or authorization. */
export const SESSION_BRAND_COOKIE = 'session_team_brand';
export interface SessionBrandSelection {
  scope: string;
  host: string;
  source: 'host' | 'team';
  url: string;
}

export function readSessionBrand(raw: string | undefined, scope: string, host: string): SessionBrandSelection | null {
  try {
    const value = JSON.parse(raw || 'null');
    return value && value.scope === scope && value.host === host &&
      (value.source === 'host' || value.source === 'team') && typeof value.url === 'string' && value.url.length > 0
      ? value : null;
  } catch { return null; }
}

/** A changed/missing identity is blank; never silently substitute a new brand. */
export async function refreshSessionBrand<T extends {url: string}>(
  selection: SessionBrandSelection,
  resolveHost: (host: string) => Promise<T | null>,
  resolveTeam: () => Promise<T | null>
): Promise<T | null> {
  try {
    const brand = await (selection.source === 'host' ? resolveHost(selection.host) : resolveTeam());
    return brand?.url === selection.url ? brand : null;
  } catch { return null; }
}

/**
 * ENG-388: the session pin for a brand the server resolved from the user's
 * custom_data.agency_team_id (an agency invitee still on the onboarding team),
 * or null when that rule doesn't apply. Such a brand outranks a host pin, so an
 * invitee who opens the Policy Printer / EmberQA dialer still gets their agency.
 * Any other result returns null and the normal host-first pin applies unchanged.
 * Mirrors the dashboard's utils/sessionBranding.ts agencyBrandSelection.
 */
export function agencyBrandSelection(
  own: {url: string; source?: string} | null,
  current: SessionBrandSelection | null,
  scope: string,
  host: string
): SessionBrandSelection | null {
  if (own?.source !== 'agency_team_id' || !own.url) return null;
  if (current?.source === 'team' && current.url === own.url) return current;
  return {scope, host, source: 'team', url: own.url};
}
