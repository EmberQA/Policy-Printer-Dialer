import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it, vi} from 'vitest';
import {FormRenderer} from '@/leads/FormRenderer';
import {ActiveCallBanner} from '@/twilio/ActiveCallBanner';
import {buildCrmContactsCsv} from '@/pages/crmExport';
import {listCrmContacts} from './api';
import {MASKED_PHONE, phoneRevealAt, TRANSFERS_CAMPAIGN_ID} from './transferPhone';

vi.mock('./api', () => ({listCrmContacts: vi.fn()}));

const call = {
	from: '+13125550142',
	callSid: 'first',
	direction: 'inbound' as const,
	startedAt: 1000,
	campaignId: TRANSFERS_CAMPAIGN_ID,
	retreaverUuid: null,
	held: false,
	holdPending: false,
	muted: false
};

describe('Transfers phone visibility', () => {
	it('uses connection time and starts a separate deadline for each call', () => {
		expect(phoneRevealAt(call, 'other', true)).toBe(181000);
		expect(phoneRevealAt({...call, callSid: 'second', startedAt: 190000}, '', true)).toBe(370000);
	});

	it('covers the SIP attribution gap without masking unrelated calls', () => {
		const pending = {...call, campaignId: null, campaignPending: true};
		expect(phoneRevealAt(pending, 'other', true)).toBe(181000);
		expect(phoneRevealAt(pending, 'other', false)).toBeNull();
		expect(phoneRevealAt({...pending, campaignId: 'other'}, TRANSFERS_CAMPAIGN_ID, true)).toBeNull();
		expect(phoneRevealAt({...call, direction: 'outbound'}, TRANSFERS_CAMPAIGN_ID, true)).toBeNull();
		expect(phoneRevealAt({...call, campaignId: null}, TRANSFERS_CAMPAIGN_ID, true)).toBe(181000);
	});

	it('keeps raw digits out of the banner and form markup while preserving answers', () => {
		const answers = {phone: call.from, first_name: 'Alex'};
		const render = (hidePhone: boolean) => renderToStaticMarkup(
			<>
				<ActiveCallBanner call={call} hidePhone={hidePhone} campaignName="Transfers"
					onHold={async () => {}} onMute={vi.fn()} onHangup={vi.fn()} />
				<FormRenderer hidePhone={hidePhone} value={answers} onChange={vi.fn()} schema={[
					{key: 'phone', label: 'Phone', type: 'text', sort_order: 1},
					{key: 'first_name', label: 'First name', type: 'text', sort_order: 2}
				]} />
			</>
		);
		const hidden = render(true);
		expect(hidden).not.toContain(call.from);
		expect(hidden).toContain(MASKED_PHONE);
		expect(hidden).toContain('Alex');
		expect(render(false).split(call.from)).toHaveLength(3);
	});

	it('keeps a restricted phone out of CSV even if a cached row has a number', async () => {
		vi.mocked(listCrmContacts).mockResolvedValue({
			statusCode: 'SP100', totalPages: 1,
			items: [{name: 'Alex', phone_restricted: true, caller_phone: call.from}]
		} as Awaited<ReturnType<typeof listCrmContacts>>);
		const csv = await buildCrmContactsCsv([]);
		expect(csv).toContain('"Alex",""');
		expect(csv).not.toContain(call.from);
	});
});
