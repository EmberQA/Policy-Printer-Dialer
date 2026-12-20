import type {DialerCampaign} from '@/lib/api';

/**
 * Campaigns whose calls show the standard Final Expense script doc (ENG-298).
 * EXPLICIT whitelist on the campaign's exact name: a new campaign never picks
 * the script up by accident — add it here. Spanish Final Expense is left out on
 * purpose (the script is English-only).
 */
export const SCRIPT_DOC_CAMPAIGNS: ReadonlySet<string> = new Set([
	'$25 Final Expense (Social Tier 3)',
	'$30 Final Expense (Social Tier 2)',
	'$35 Final Expense (Social Tier 1)',
	'$35 Final Expense (Blended Exclusive Tier 2)',
	'$40 Final Expense (Blended Exclusive Tier 1)',
	'$55 Final Expense (CTV Tier 3)',
	'$60 Final Expense (CTV Tier 2)',
	'$65 Final Expense (CTV Tier 1)',
	'$25 Final Expense (Social)',
	'$30 [Accelerated] Final Expense (Social)',
	'$35 Final Expense (CTV) (Line B)',
	'$35 Final Expense CTV + Premium Social (Blended)',
	'$55 Final Expense (CTV)',
	'Final Expense (Social)',
	'[Accelerated] Final Expense (Social)',
	'Final Expense (CTV)',
	'Final Expense (Pre Screened)',
	'XFG Final Expense',
	'Haydn (CTV)',
	'Haydn (Social)',
	'Haydn CTV Campaign',
	'Haydn Social Campaign'
]);

export const showsScriptDoc = (
	campaignName: string | null | undefined
): boolean =>
	Boolean(campaignName && SCRIPT_DOC_CAMPAIGNS.has(campaignName.trim()));

// Same dialer campaign as the transfer lead prefill. The display name includes the price.
const TRANSFERS_CAMPAIGN_ID = 'c109ad15-7eef-4bdb-a5cd-4980c12c627c';

export type ScriptVariant = 'standard' | 'transfers';

export function scriptVariantForCampaign(
	campaign: Pick<DialerCampaign, 'id' | 'name'> | null | undefined
): ScriptVariant | null {
	if (campaign?.id === TRANSFERS_CAMPAIGN_ID) return 'transfers';
	return showsScriptDoc(campaign?.name) ? 'standard' : null;
}
