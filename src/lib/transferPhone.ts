import {useLayoutEffect, useState} from 'react';
import type {ActiveCall} from '@/twilio/useDevice';

export const TRANSFERS_CAMPAIGN_ID = 'c109ad15-7eef-4bdb-a5cd-4980c12c627c';
export const MASKED_PHONE = '(•••) •••-••••';
const REVEAL_AFTER_MS = 180_000;

type Call = Pick<ActiveCall, 'direction' | 'campaignId' | 'campaignPending' | 'startedAt' | 'callSid'>;

export function phoneRevealAt(
	call: Call | null,
	formCampaignId: string,
	canReceiveTransfers: boolean
): number | null {
	if (call?.direction !== 'inbound') return null;
	// A direct SIP call can connect before inboundStart identifies the buyer.
	// A manual form selection must never override a routed transfer.
	const transfer = (call.campaignId || formCampaignId) === TRANSFERS_CAMPAIGN_ID;
	const pending = !call.campaignId && call.campaignPending && canReceiveTransfers;
	return transfer || pending ? call.startedAt + REVEAL_AFTER_MS : null;
}

/** One deadline per connected call. Wrap-up retains a successful reveal, but
 * waiting on a disposition after an early hangup never earns one. */
export function useTransferPhoneHidden(
	call: Call | null,
	connected: boolean,
	formCampaignId: string,
	canReceiveTransfers: boolean
) {
	const deadline = phoneRevealAt(call, formCampaignId, canReceiveTransfers);
	const key = call && deadline !== null ? `${call.callSid}:${deadline}` : null;
	const [revealed, setRevealed] = useState<string | null>(null);
	useLayoutEffect(() => {
		if (!connected || !key || deadline === null) return;
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			setRevealed(key);
			return;
		}
		const timer = window.setTimeout(() => setRevealed(key), remaining);
		return () => window.clearTimeout(timer);
	}, [connected, deadline, key]);
	return key !== null && key !== revealed;
}
