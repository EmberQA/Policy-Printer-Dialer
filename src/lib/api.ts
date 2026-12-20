import {getUser} from '@/auth/session';
import {isVerifiedDemoUser} from '@/demo/scope';
import {store as demoStore} from '@/demo/store';
/**
 * Axios layer for the EmberQA backend.
 *
 * The backend's auth gate expects the access+refresh JWTs in ONE header:
 *   Authorization: <access>,<refresh>
 * and, when it rotates the access token, returns the fresh one in the RESPONSE
 * BODY as `newAccessToken` / `newRefreshToken` (not headers). So we:
 *   - attach the combined Authorization header on every request, and
 *   - capture both rotated tokens from every response body and store them.
 *
 * All authenticated endpoints are POSTs under VITE_API_BASE/api/v1/qualityscore
 * with an empty-ish JSON body (the backend reads authPayload server-side).
 */

import axios, {AxiosInstance, type AxiosRequestConfig} from 'axios';
import {
	getAccessToken,
	getRefreshToken,
	setAccessToken,
	setRefreshToken,
	clearSession
} from '@/auth/session';
// Type-only, so no runtime edge is added between the wire layer and the transport
// layer it feeds. Imported rather than mirrored (the way TwilioDeviceStatus is)
// because a SECOND copy of this particular union is exactly how a transport and the
// server's idea of a transport would quietly drift apart.
import type {VoiceProvider} from '@/voice/VoiceTransport';
import type {RankingProgressResponse} from '@/ranking/types';

// Prod build (`vite build`) targets the deployed backend; dev (`vite`) targets
// the LOCAL backend on :3000 (matches EmberQA's fetchWithAuth convention — 3001
// is the EmberQA frontend, not the API). Still overridable by VITE_API_BASE if a
// build ever needs a different host.
const API_BASE =
	import.meta.env.VITE_API_BASE ??
	(import.meta.env.PROD ? 'https://api.emberqa.com' : 'http://localhost:3000');

/** The backend origin, for the few routes that live OUTSIDE /api/v1. */
export const API_ORIGIN = API_BASE;

export const api: AxiosInstance = axios.create({
	baseURL: `${API_BASE}/api/v1`
});

api.interceptors.request.use((config) => {
	if (isVerifiedDemoUser(getUser())) {
		const path = (config.url ?? '').replace(/^\/qualityscore/, '');
		const liveReads = new Set([
			'/teams/branding/mine',
			'/policyPrinter/dialer/hotStates',
			'/policyPrinter/ranking/progress',
			'/policyPrinter/dialer/crm/list',
			'/policyPrinter/dialer/leads/list',
			'/policyPrinter/dialer/lead/detail',
			'/policyPrinter/dialer/activity/summary',
			'/policyPrinter/outboundLeads/list',
			'/policyPrinter/outboundLeads/lead/get'
		]);
		if (!liveReads.has(path)) config.adapter = async request => {
			const body = typeof request.data === 'string' ? JSON.parse(request.data) : request.data ?? {};
			const data = demoStore.request(path, body);
			return {
				data: {statusCode: 'SP100', statusMessage: 'Simulated demo action', data},
				status: 200, statusText: 'OK', headers: {}, config: request
			};
		};
	}

	const access = getAccessToken();
	const refresh = getRefreshToken();
	if (access && refresh) {
		config.headers = config.headers ?? {};
		config.headers.Authorization = `${access},${refresh}`;
	}
	return config;
});

/**
 * Store whichever tokens the backend re-issued on this response.
 *
 * Runs on error responses as well as successful ones: the backend re-mints tokens
 * whenever the access token has expired and returns them in the body of whatever
 * response it was already sending, so a request that both refreshed AND failed on
 * business logic would otherwise throw the fresh tokens away.
 */
const captureRotatedTokens = (data: any): void => {
	const newAccessToken = data?.newAccessToken;
	if (typeof newAccessToken === 'string' && newAccessToken.length > 0) {
		setAccessToken(newAccessToken);
	}
	// The refresh token slides — the backend re-issues it with a fresh 7-day expiry
	// each time it is spent. Storing it is what keeps a running dialer signed in
	// indefinitely; ignoring it would age the session out 7 days after LOGIN
	// regardless of use, and could end a session mid-call.
	const newRefreshToken = data?.newRefreshToken;
	if (typeof newRefreshToken === 'string' && newRefreshToken.length > 0) {
		setRefreshToken(newRefreshToken);
	}
};

api.interceptors.response.use(
	(response) => {
		captureRotatedTokens(response.data);
		return response;
	},
	(error) => {
		// A 401 means both tokens are dead — the session is unrecoverable here
		// (no password login on the dialer). Clear it; the app routes back to the
		// "relaunch from main app" screen.
		if (error?.response?.status === 401) {
			clearSession();
		} else {
			captureRotatedTokens(error?.response?.data);
		}
		return Promise.reject(error);
	}
);

/**
 * POST a qualityscore endpoint (path relative to /api/v1/qualityscore).
 *
 * The authed backend wraps every payload via responseHandler as
 * `{ statusCode, statusMessage, data: {...fields} }` (nested — like all EmberQA
 * endpoints; only the unauth handoff/webhook routes are flat). Our response types
 * + callers expect the fields AND statusCode/statusMessage together at the top
 * level, so we FLATTEN: spread `data` up and re-attach statusCode/statusMessage.
 * One place → every caller (presence, campaigns, leads, twilio token, …) sees the
 * right shape.
 */
export const qsPost = async <T = any>(
	path: string,
	body: Record<string, unknown> = {},
	config?: AxiosRequestConfig
): Promise<T> => {
	const res = await api.post(`/qualityscore${path}`, body, config);
	const envelope = res.data ?? {};
	return {
		...(envelope.data ?? {}),
		statusCode: envelope.statusCode,
		statusMessage: envelope.statusMessage
	} as T;
};

/** The caller's dialer profile (lazily created server-side). */
export interface DialerProfileResponse {
	statusCode: string;
	statusMessage: string;
	dialer_enabled?: boolean;
	access_paused?: boolean;
	provisioned?: boolean;
	capabilities?: {
		call_participant_version?: number;
		outbound_lifecycle_version?: number;
		supervision_version?: number;
		/** ENG-308: from version 1, `quoter_access` is authoritative. */
		quoter_version?: number;
	};
	/** ENG-308: the agent has the quoter add-on (or a pool seat that includes it).
	 *  The backend quote gate enforces it; this only drives the buttons. */
	quoter_access?: boolean;
	/** Backend-decided: this caller has agents under them AND a seat that can receive
	 *  a supervisor leg. Gates the Agents tab; per-agent buttons are gated per row. */
	supervision?: {available: boolean};
	agent?: {
		id: string;
		org_id: string;
		user_id: string;
		twilio_identity: string;
		/** The number that takes calls on the agent's CURRENT carrier. Prefer this;
		 *  `twilio_phone_number` is the raw column and is null for a Telnyx agent. */
		phone_number?: string | null;
		twilio_phone_number: string | null;
		/** ENG-321: stable 6-char customer-support ID (from the linked qs_agent).
		 *  Null when the user has no linked agent row yet. */
		support_id?: string | null;
	};
}

export const fetchDialerProfile = (): Promise<DialerProfileResponse> =>
	qsPost('/policyPrinter/dialer/profile');

/* ------------------------------------------------------------------------- */
/* ENG-317: team branding (dynamic brand overlay from the DB)                */
/* ------------------------------------------------------------------------- */

export interface DialerTeamBranding {
	coaching_url?: string | null;
	dialer_training_url?: string | null;
	url: string;
	brand_name: string;
	brand_logo: string;
	brand_logo_url: string | null;
	/** /teams/branding/mine only (ENG-388): 'agency_team_id' outranks a host pin. */
	source?: 'agency_team_id' | 'membership';
}

export interface MyBrandingResponse {
	statusCode: string;
	statusMessage: string;
	branding: DialerTeamBranding | null;
	team_id: string | null;
}

/**
 * The authenticated viewer's resolved team branding (nearest-branded-ancestor
 * walk, server-side). Returns `branding: null` when no ancestor is branded.
 */
export const fetchMyBranding = (): Promise<MyBrandingResponse> =>
	qsPost('/teams/branding/mine');

/**
 * ENG-317: pre-auth hostname → branding resolver. Hits the UNAUTHENTICATED
 * `/public/v1/branding/resolveByHost` so the dialer can render the correct
 * brand livery before (or without) the handoff code exchange. Mirror of the
 * dashboard's `resolveBrandingByHostnamePublic` — same response envelope:
 * `{ statusCode: 'SP100', data: { branding: {brand_name, brand_logo_url, url} | null } }`.
 */
export const resolveBrandingByHostnamePublic = async (
	hostname: string,
	throwOnError = false
): Promise<{branding: DialerTeamBranding} | null> => {
	try {
		const res = await axios.get(
			`${API_BASE}/public/v1/branding/resolveByHost`,
			{params: {hostname}}
		);
		const body = res.data as {
			statusCode?: string;
			data?: {branding?: DialerTeamBranding | null};
		};
		if (body?.statusCode !== 'SP100') throw new Error('Brand resolution failed');
		const branding = body.data?.branding ?? null;
		if (!branding) return null;
		return {branding};
	} catch (error) {
		if (throwOnError) throw error;
		return null;
	}
};

export const fetchRankingProgress = (): Promise<RankingProgressResponse> =>
	qsPost('/policyPrinter/ranking/progress');

/** One state the org has been taking calls from, and how many. */
export interface HotStateCount {
	state: string;
	call_count: number;
}

/** Every call the ORG took over the trailing window, hottest state first. */
export interface HotStatesResponse {
	statusCode: string;
	statusMessage: string;
	window_hours?: number;
	states?: HotStateCount[];
	total_calls?: number;
}

export const fetchHotStates = (): Promise<HotStatesResponse> =>
	qsPost('/policyPrinter/dialer/hotStates');

/** One jurisdiction the licensing picker offers. `code` is the Retreaver geo value
 *  (`us-fl`) the API stores; abbr/name are for display only. */
export interface LicensedJurisdiction {
	code: string;
	abbr: string;
	name: string;
}

/** The agent's own licensed states, plus the catalogue to render them against.
 *
 *  The catalogue is served rather than kept here on purpose: the backend derives it from
 *  the same alias table it parses submissions with, so the picker can never offer a state
 *  that a save would then silently drop. */
export interface LicensedStatesResponse {
	statusCode: string;
	statusMessage: string;
	states?: string[];
	jurisdictions?: LicensedJurisdiction[];
	configured?: boolean;
}

export const fetchLicensedStates = (): Promise<LicensedStatesResponse> =>
	qsPost('/policyPrinter/dialer/licensedStates/get');

/** Replace the agent's licensed states. At least one is required — the backend refuses
 *  an empty list rather than storing one that could never reach Retreaver. */
export const saveLicensedStates = (
	states: string[]
): Promise<LicensedStatesResponse> =>
	qsPost('/policyPrinter/dialer/licensedStates/set', {states});

/* -------------------------------------------------------------------------- */
/* Presence / heartbeat / campaigns (Subplan 02)                              */
/* -------------------------------------------------------------------------- */

/** Toggled availability the agent controls. */
export type PresenceStatus = 'ready' | 'paused';

/** Twilio Device registration state the FE reports each heartbeat (Subplan 03
 *  wires the real value; until then the dialer reports 'offline'). */
export type TwilioDeviceStatus =
	| 'registered'
	| 'offline'
	| 'connecting'
	| 'error';

/** Live presence row mirrored from the backend. */
export interface DialerPresence {
	agent_id: string;
	org_id: string;
	user_id: string;
	status: PresenceStatus;
	selected_campaign_id: string | null;
	on_call: boolean;
	/** @deprecated Reservation leases are retired; retained as null for compatibility. */
	reserved_at: string | null;
	reserved_call_uuid: string | null;
	reserved_retreaver_call_uuid: string | null;
	/** @deprecated Reservation leases are retired; retained as null for compatibility. */
	reserved_campaign_id: string | null;
	bridging_call_sid: string | null;
	bridging_claimed_at: string | null;
	bridging_claim_fresh: boolean | null;
	last_heartbeat_at: string | null;
	session_id: string | null;
	twilio_device_status: TwilioDeviceStatus | null;
	updated_at: string;
}

export interface CreditNotification {
	id: string;
	call_id: string;
	credit_outcome: string;
	created_at: string;
	caller_phone: string | null;
	call_started_at: string | null;
	campaign_name: string | null;
}

/** Presence endpoints return the row plus the recomputed numeric availability
 *  (exactly what Retreaver would see right now). */
export interface PresenceResponse {
	statusCode: string;
	statusMessage: string;
	available?: 0 | 1;
	presence?: DialerPresence | null;
	/** Heartbeat only: a supervisor is WHISPERING to this agent right now (monitor is
	 *  deliberately silent and never reported). */
	supervision?: {role: 'whisper'; supervisor_name: string} | null;
	/**
	 * Which carrier the SERVER has this agent on. Only the heartbeat returns it, which
	 * is why it is optional here — the other presence mutations share this envelope.
	 *
	 * ⚠️ A TRANSPORT SELECTOR, NEVER SOMETHING TO RENDER. It is the one carrier-shaped
	 * value that reaches the agent's browser at all, and it exists solely so a switch
	 * made in the admin panel rebuilds a running session's transport instead of waiting
	 * for the agent to happen to reload. Nothing may put it, or any word derived from
	 * it, in front of the agent.
	 */
	voice_provider?: VoiceProvider;
}

/** A campaign the agent is linked to, plus this agent's per-campaign `ready` toggle. */
export interface DialerCampaign {
	id: string;
	org_id: string;
	name: string;
	description: string;
	speed: 1 | 2 | 3 | 4;
	default_form_id: string | null;
	active: boolean;
	created_at: string;
	updated_at: string;
	/** Whether the agent has armed this campaign's buyer (per-campaign ready toggle). */
	ready: boolean;
	/** Retreaver Hard-cap usage, loaded after the core dialer bootstrap. Undefined is
	 * still loading; null means this campaign's target usage was unavailable. */
	calls_used?: number | null;
	calls_allotted?: number | null;
	calls_remaining?: number | null;
	calls_remaining_status?: CampaignRemainingCallsStatus;
	/** Retreaver Daily-cap usage for this (agent, campaign) buyer, counting TODAY only
	 * (Retreaver resets it nightly). Null when the buyer has no daily cap — the UI
	 * shows a plain remaining count in that case, no "x of y". */
	daily_cap?: number | null;
	daily_used?: number | null;
	daily_remaining?: number | null;
}

export interface CampaignsResponse {
	statusCode: string;
	statusMessage: string;
	campaigns?: DialerCampaign[];
}

export interface CampaignRemainingCalls {
	campaign_id: string;
	campaign_name: string | null;
	calls_remaining_status: CampaignRemainingCallsStatus;
	calls_used: number | null;
	calls_allotted: number | null;
	calls_remaining: number | null;
	daily_cap: number | null;
	daily_used: number | null;
	daily_remaining: number | null;
}

export type CampaignRemainingCallsStatus =
	| 'available'
	| 'buyer_id_not_configured'
	| 'hard_cap_not_configured'
	| 'retreaver_not_configured'
	| 'invalid_hard_cap'
	| 'retreaver_unavailable';

export interface CampaignRemainingCallsResponse {
	statusCode: string;
	statusMessage: string;
	campaigns?: CampaignRemainingCalls[];
}

/** Post one heartbeat. `sessionId` ties the beat to this browser tab; until the
 *  Twilio device exists (Subplan 03) the device status is reported as 'offline'. */
export const postHeartbeat = (
	sessionId: string,
	deviceStatus: TwilioDeviceStatus
): Promise<PresenceResponse> =>
	qsPost('/policyPrinter/dialer/heartbeat', {
		session_id: sessionId,
		device_status: deviceStatus
	});

export interface PendingCreditNotificationResponse {
	statusCode: string;
	statusMessage: string;
	credit_notification?: CreditNotification | null;
}

/** Poll for the oldest unacknowledged credit popup. Runs on its own slower (~30s)
 *  timer — moved OFF the 5s heartbeat so the pending-credit JSONB scan runs far less
 *  often (DB load reduction). Hits the pre-RBAC dialer-liveness route. */
export const postCreditNotificationPending =
	(): Promise<PendingCreditNotificationResponse> =>
		qsPost('/policyPrinter/dialer/creditNotification/pending');

export const acknowledgeCreditNotification = (
	notificationId: string
): Promise<{statusCode: string; statusMessage: string}> =>
	qsPost('/policyPrinter/dialer/creditNotification/acknowledge', {
		notification_id: notificationId
	});

/** Read current presence + availability (UI bootstrap). */
export const getPresence = (): Promise<PresenceResponse> =>
	qsPost('/policyPrinter/dialer/presence/get');

/**
 * Set presence intent. Two orthogonal controls, omit a field to leave it unchanged:
 *   - `status`: the global ready/paused master switch over all the agent's buyers.
 *   - `campaign_id` + `ready`: arm/disarm ONE campaign's buyer (per-campaign toggle).
 */
export const setPresence = (input: {
	status?: PresenceStatus;
	campaign_id?: string | null;
	ready?: boolean;
}): Promise<PresenceResponse> =>
	qsPost('/policyPrinter/dialer/presence/set', input);

/** Arm or disarm one campaign's buyer for this agent (per-campaign ready toggle). */
export const setCampaignReady = (
	campaignId: string,
	ready: boolean
): Promise<PresenceResponse> =>
	qsPost('/policyPrinter/dialer/presence/set', {
		campaign_id: campaignId,
		ready
	});

/** The agent's linked campaigns, each with its per-agent `ready` toggle. */
export const listCampaigns = (): Promise<CampaignsResponse> =>
	qsPost('/policyPrinter/dialer/campaigns/list');

/** Current Retreaver Hard-cap usage for each campaign linked to this agent. */
export const listCampaignRemainingCalls =
	(): Promise<CampaignRemainingCallsResponse> =>
		qsPost('/policyPrinter/dialer/campaigns/remainingCalls');

/* -------------------------------------------------------------------------- */
/* Softphone token (Subplan 03; provider-neutral since ENG-159 Subplan 05)    */
/* -------------------------------------------------------------------------- */

export interface VoiceTokenResponse {
	statusCode: string;
	statusMessage: string;
	/**
	 * Which carrier this token is for. THE BACKEND DECIDES — it reads
	 * `dialer_agents.voice_provider` — so flipping an agent changes the transport the
	 * browser builds on its next token fetch, with no deploy and no client flag.
	 * Absent on a failure response.
	 */
	provider?: 'telnyx' | 'twilio';
	token?: string;
	identity?: string;
	/**
	 * An administrator pinned this agent's network. The wizard must not run at all when it
	 * is true — in either direction, and not run-and-be-refused. Rides on the one call
	 * every dialer boot already makes rather than costing a second endpoint.
	 */
	provider_locked?: boolean;
}

/**
 * Mint a voice access token for this browser client.
 *
 * Replaced `getTwilioToken()` / `/dialer/twilio/token` in ENG-159 Subplan 05. Clean cut
 * with no fallback: 00–08 ship as ONE release, so there is never a dialer build talking
 * to a backend without this route, and a fallback path could only hide a broken primary.
 * The backend's legacy alias can be deleted in Subplan 08.
 */
export const getVoiceToken = (): Promise<VoiceTokenResponse> =>
	qsPost('/policyPrinter/dialer/voice/token');

/**
 * Ring this agent's own browser with the live audio test (Telnyx agents only).
 * `test_id` is generated here BEFORE the call: the INVITE can beat this response, so
 * the transport must already be waiting for it (`expectEchoTest`). `caller_number` is
 * the transport's fallback match when the INVITE carries no test header.
 */
export const startEchoTestCall = (testId: string): Promise<{
	statusCode: string; statusMessage: string; caller_number?: string;
}> => qsPost('/policyPrinter/dialer/voice/echoTest', {test_id: testId});

export const authorizeCallParticipant =(parentCallSid: string, attemptId: string, to: string): Promise<{
	statusCode: string; statusMessage: string;
	participant: {attempt_id: string; from: string; to: string};
}> => qsPost('/policyPrinter/dialer/call/participant/start', {parent_call_sid: parentCallSid, attempt_id: attemptId, to});

export const recordCallParticipant = (input: {
	parent_call_sid: string; attempt_id: string; sequence: number;
	status: 'dialing' | 'ringing' | 'private' | 'merged' | 'ending' | 'completed' | 'failed';
	browser_call_id: string; telnyx_leg_id?: string; telnyx_session_id?: string;
}): Promise<{statusCode: string; statusMessage: string}> => qsPost('/policyPrinter/dialer/call/participant/event', input);

/* -------------------------------------------------------------------------- */
/* The network wizard (ENG-159 Subplan 07)                                    */
/*                                                                             */
/* ⚠️ Nothing in this block may put a carrier name, "Primary" or "Fallback" in  */
/* front of the agent. The wizard's whole promise is that it just works.       */
/* -------------------------------------------------------------------------- */

/**
 * Mint a Primary-network token for an agent currently on Fallback, so the wizard can test
 * whether they can go back.
 *
 * ⚠️ A NON-SUCCESS HERE IS THE ORDINARY ANSWER, not an error to surface: it means this
 * agent is not a promotion candidate (already on Primary, administrator-pinned, or never
 * provisioned on Primary). `/voice/token` mints against the ACTIVE carrier by design, so
 * without this route an agent on Fallback has nothing to test Primary with and the
 * promotion path is impossible rather than merely unbuilt.
 */
export const getVoiceProbeToken = (): Promise<VoiceTokenResponse> =>
	qsPost('/policyPrinter/dialer/voice/probeToken');

export interface VoiceFallbackResponse {
	statusCode: string;
	statusMessage: string;
	ok?: boolean;
}

/**
 * Move this agent onto `provider`. Self-only — the backend uses the caller's own ids and
 * never reads a user from the body, and it will not accept the administrator pin here.
 *
 * `diagnostics` rides into the flip's own `provider_switched` row, which is why the wizard
 * does not separately record an outcome that ended in a flip.
 */
export const postVoiceFallback = (
	provider: 'telnyx' | 'twilio',
	diagnostics?: Record<string, unknown>
): Promise<VoiceFallbackResponse> =>
	qsPost('/policyPrinter/dialer/voice/fallback', {
		provider,
		...(diagnostics ? {diagnostics} : {})
	});

/**
 * Record a wizard outcome that did NOT end in a flip: a plain pass (the denominator
 * without which a failure count means nothing), a fail-then-pass flap, or a promotion
 * probe that failed. Best-effort on both ends — it must never fail a dialer boot.
 */
export const recordNetworkTest = (payload: {
	passed: boolean;
	direction: 'stay' | 'promote' | 'demote';
	failed_stage?: string | null;
	detail?: Record<string, unknown>;
}): Promise<{statusCode: string; statusMessage: string}> =>
	qsPost('/policyPrinter/dialer/voice/networkTest', payload);

export interface StartOutboundCallResponse {
	statusCode: string;
	statusMessage: string;
	attempt_id?: string;
	/** Twilio CallSid of the placed call (present on success). */
	call_sid?: string;
	call_status?: string | null;
}

/**
 * Place an outbound call to `to`. The backend REST-originates the call presenting
 * the agent's own DID as caller ID, then bridges the answered customer to this
 * agent's browser (it arrives as an incoming leg) and blocks inbound routing for the
 * duration. `to` may be any format the agent typed — the backend normalizes +
 * validates it (US/CA only). The persistent device/session layer owns pending-call
 * correlation and ringback around this request.
 *
 * `outboundLeadId` (ENG-234) ties the call to a purchased lead: the backend checks
 * the lead is this agent's and that `to` is its number, and records the accepted
 * attempt itself — the browser never counts calls. `directLeadId` applies the
 * same tracking to a direct delivery's CRM record.
 */
export const startOutboundCall = (
	to: string,
	attemptId: string,
	outboundLeadId?: string | null,
	directLeadId?: string | null
): Promise<StartOutboundCallResponse> =>
	qsPost(
		'/policyPrinter/dialer/call/start',
		{
			to,
			attempt_id: attemptId,
			...(outboundLeadId ? {outbound_lead_id: outboundLeadId} : {}),
			...(directLeadId ? {direct_lead_id: directLeadId} : {})
		},
		{timeout: OUTBOUND_START_REQUEST_TIMEOUT_MS}
	);

export type OutboundCallLifecycleState =
	| 'idle'
	| 'starting'
	| 'ringing'
	| 'active'
	| 'terminal';

export interface OutboundCallStatusResponse {
	statusCode: string;
	statusMessage: string;
	state?: OutboundCallLifecycleState;
	owned?: boolean;
	attempt_id?: string | null;
	call_sid?: string | null;
	call_status?: string | null;
	to_number?: string | null;
	started_at?: string | null;
	answered_at?: string | null;
	ended_at?: string | null;
}

/** Recover/reconcile an exact per-tab attempt after reload/response loss. The
 * backend also supports an omitted id for diagnostics, but the browser retains the
 * id in sessionStorage so another tab cannot claim ownership. */
export const getCurrentOutboundCall = (
	attemptId?: string | null
): Promise<OutboundCallStatusResponse> =>
	qsPost('/policyPrinter/dialer/call/status', {
		...(attemptId ? {attempt_id: attemptId} : {})
	});

export interface CancelOutboundCallResponse {
	statusCode: string;
	statusMessage: string;
	attempt_id?: string | null;
	call_sid?: string;
	call_status?: string | null;
}

/** Stop an owned pending outbound parent call before the browser leg connects. */
export const cancelOutboundCall = (input: {
	callSid?: string | null;
	attemptId?: string | null;
}): Promise<CancelOutboundCallResponse> =>
	qsPost('/policyPrinter/dialer/call/cancel', {
		...(input.callSid ? {call_sid: input.callSid} : {}),
		...(input.attemptId ? {attempt_id: input.attemptId} : {})
	});

export const OUTBOUND_LIFECYCLE_VERSION = 2;
const OUTBOUND_START_REQUEST_TIMEOUT_MS = 15_000;

/** Signal call accept (true) / disconnect (false) → flips the on_call flag so
 *  mid-call availability is 0. Returns the recomputed availability/presence. */
export const setOnCall = (
	onCall: boolean,
	/** Carrier ids of the leg just accepted (Telnyx only). The backend matches a
	 *  supervisor's Listen/Whisper against the session id. */
	liveCall?: {sessionId?: string; legId?: string} | null
): Promise<PresenceResponse> =>
	qsPost('/policyPrinter/dialer/presence/onCall', {
		on_call: onCall,
		...(liveCall?.sessionId ? {telnyx_session_id: liveCall.sessionId} : {}),
		...(liveCall?.legId ? {telnyx_leg_id: liveCall.legId} : {})
	});

/* -------------------------------------------------------------------------- */
/* Supervision (monitor / whisper) — the Agents tab                            */
/* -------------------------------------------------------------------------- */

export type SupervisionRole = 'monitor' | 'whisper';
export type SupervisionSessionStatus = 'reserved' | 'dialing' | 'active' | 'ended' | 'failed';

export interface SupervisableAgent {
	id: string;
	user_id: string;
	username: string | null;
	first_name: string | null;
	last_name: string | null;
	status: PresenceStatus;
	on_call: boolean;
	live_state_changed_at: string;
	last_heartbeat_at: string;
	twilio_device_status: TwilioDeviceStatus | null;
	armed_campaigns: string[];
	/** A supervisor could join this agent's call right now. */
	supervisable: boolean;
	supervised_by: {
		user_id: string;
		first_name: string | null;
		last_name: string | null;
		role: SupervisionRole;
	} | null;
}

export interface SupervisionSession {
	id: string;
	target_user_id: string;
	target_agent_id: string;
	supervisor_call_control_id: string | null;
	role: SupervisionRole;
	status: SupervisionSessionStatus;
	started_at: string;
	answered_at: string | null;
	ended_at: string | null;
}

export interface SupervisableAgentsResponse {
	statusCode: string;
	statusMessage: string;
	agents?: SupervisableAgent[];
	supervisor?: {eligible: boolean; reason: string | null; message: string};
	active_session?: SupervisionSession | null;
}

export const listSupervisableAgents = (): Promise<SupervisableAgentsResponse> =>
	qsPost('/policyPrinter/dialer/supervision/agents/list');

export const startSupervision = (input: {
	session_id: string;
	target_user_id: string;
	role: SupervisionRole;
}): Promise<{
	statusCode: string;
	statusMessage: string;
	session?: SupervisionSession;
	target?: {user_id: string; first_name: string | null; last_name: string | null};
}> => qsPost('/policyPrinter/dialer/supervision/start', input, {timeout: 20_000});

export const switchSupervisionRole = (
	sessionId: string,
	role: SupervisionRole
): Promise<{statusCode: string; statusMessage: string; session?: SupervisionSession}> =>
	qsPost('/policyPrinter/dialer/supervision/switchRole', {session_id: sessionId, role});

export const stopSupervision = (
	sessionId: string
): Promise<{statusCode: string; statusMessage: string; session?: SupervisionSession}> =>
	qsPost('/policyPrinter/dialer/supervision/stop', {session_id: sessionId});

export const getCurrentSupervision = (): Promise<{
	statusCode: string;
	statusMessage: string;
	session?: SupervisionSession | null;
}> => qsPost('/policyPrinter/dialer/supervision/current');

/* -------------------------------------------------------------------------- */
/* Direct-SIP inbound lifecycle events (ENG-211)                              */
/* -------------------------------------------------------------------------- */

/** inboundStart response: the server-resolved campaign attribution for the call
 *  (a direct SIP INVITE carries no X-Campaign-Id header). */
export interface InboundCallStartResponse {
	statusCode: string;
	statusMessage: string;
	campaign_id?: string | null;
}

/** A direct-SIP Retreaver call just landed (no TeXML webhook saw it). The backend
 *  claims the ring slot, consumes the Retreaver attribution reservation, and
 *  creates the dialer_calls row keyed by OUR browser leg id — which is what lead
 *  and disposition saves already send as `twilio_call_sid`. Best-effort at every
 *  call site: bookkeeping must never gate the already-ringing call. */
export const postInboundCallStart = (input: {
	client_call_sid: string;
	retreaver_call_uuid: string | null;
	caller_phone: string | null;
}): Promise<InboundCallStartResponse> =>
	qsPost('/policyPrinter/dialer/call/inboundStart', {...input});

/** The browser accepted a direct-SIP leg: stamps answered_at and binds the
 *  presence bridge slot to this exact leg (the crash self-heal keys off it). */
export const postInboundCallAnswered = (
	clientCallSid: string
): Promise<{statusCode: string; statusMessage: string}> =>
	qsPost('/policyPrinter/dialer/call/inboundAnswered', {
		client_call_sid: clientCallSid
	});

/** A direct-SIP leg ended: stamps ended_at and releases the presence slot
 *  (paused for wrap-up). Idempotent — safe to retry and to race the Retreaver
 *  end-of-call webhook. */
export const postInboundCallEnded = (
	clientCallSid: string,
	diagnostics?: import('@/voice/VoiceTransport').CallEndDiagnostics
): Promise<{statusCode: string; statusMessage: string}> =>
	qsPost('/policyPrinter/dialer/call/inboundEnded', {
		client_call_sid: clientCallSid,
		diagnostics
	});

/* -------------------------------------------------------------------------- */
/* Lead workflow — form bundle, save (Subplan 04)                             */
/* -------------------------------------------------------------------------- */

/** The field types a lead form can render (mirrors the backend contract). */
export type FormFieldType =
	| 'text'
	| 'textarea'
	| 'phone'
	| 'email'
	| 'number'
	| 'date'
	| 'select'
	| 'radio'
	| 'checkbox'
	| 'boolean';

export interface FormFieldOption {
	value: string;
	label: string;
}

/** One field in a form's ordered schema. label/help are ALWAYS plain text. */
export interface FormField {
	key: string;
	label: string;
	help?: string;
	type: FormFieldType;
	required?: boolean;
	options?: FormFieldOption[];
	sort_order: number;
	active?: boolean;
}

/** The published lead form for a campaign (latest version). */
export interface DialerForm {
	id: string;
	org_id: string;
	form_key: string;
	version: number;
	name: string;
	status: 'draft' | 'published' | 'archived';
	schema: FormField[];
	created_at: string;
	updated_at: string;
}

/** A call-outcome the agent picks after a call. */
export interface DialerDisposition {
	id: string;
	org_id: string;
	campaign_id: string | null;
	disposition_key: string;
	label: string;
	sort_order: number;
	active: boolean;
}

export interface TransferPrefill {
	first_name?: string;
	last_name?: string;
	address?: string;
	age?: number;
	state?: string;
	zip?: string;
}

/** leadForm/get response: the active form (null = none published) + dispositions. */
export interface LeadFormBundleResponse {
	statusCode: string;
	statusMessage: string;
	form?: DialerForm | null;
	dispositions?: DialerDisposition[];
	caller_state?: string | null;
	lead_prefill?: TransferPrefill;
	lead_prefill_pending?: boolean;
}

/** lead/save + lead/update response. */
export interface SaveLeadResponse {
	statusCode: string;
	statusMessage: string;
	lead_id?: string;
}

/** call/disposition response for a completed call with no saved lead. */
export interface SaveCallDispositionResponse {
	statusCode: string;
	statusMessage: string;
	call_id?: string;
}

/** Fetch the active form + dispositions for the selected campaign. */
export const getLeadFormBundle = (
	campaignId: string,
	callSid?: string | null
): Promise<LeadFormBundleResponse> =>
	qsPost('/policyPrinter/dialer/leadForm/get', {
		campaign_id: campaignId,
		twilio_call_sid: callSid ?? null
	});

/** Fetch edit options for an existing lead, including leads from retired campaigns. */
export const getLeadEditBundle = (
	leadId: string,
	campaignId: string
): Promise<LeadFormBundleResponse> =>
	qsPost('/policyPrinter/dialer/leadForm/get', {
		lead_id: leadId,
		// Older backend instances still require the campaign during rollout.
		campaign_id: campaignId
	});

/** Persist the selected outcome directly on a call without creating a lead. */
export const saveCallDisposition = (payload: {
	campaign_id: string;
	twilio_call_sid: string;
	caller_phone?: string | null;
	disposition_id: string;
}): Promise<SaveCallDispositionResponse> =>
	qsPost('/policyPrinter/dialer/call/disposition', payload);

/** Save a lead captured during/after a call. The backend validates server-side. */
export const saveLead = (payload: {
	campaign_id: string;
	twilio_call_sid?: string | null;
	caller_phone?: string | null;
	name?: string | null;
	disposition_id?: string | null;
	form_data: Record<string, unknown>;
}): Promise<SaveLeadResponse> =>
	qsPost('/policyPrinter/dialer/lead/save', payload);

/** Update an existing lead (owning-agent only). Only provided fields change. */
export const updateLead = (payload: {
	lead_id: string;
	name?: string | null;
	disposition_id?: string | null;
	form_data?: Record<string, unknown>;
}): Promise<SaveLeadResponse> =>
	qsPost('/policyPrinter/dialer/lead/update', payload);

/* -------------------------------------------------------------------------- */
/* CRM activity tracker — unified leads + calls: list / detail / recording     */
/* -------------------------------------------------------------------------- */

/** What an activity row is: a saved lead, a call with no form saved, or both. */
export type ActivityKind = 'lead' | 'call' | 'both';
export type ActivityDirection = 'inbound' | 'outbound';

/** Filters for the activity list. Omit/blank a field to not filter on it. */
export interface ActivityFilters {
	campaign_id?: string | null;
	disposition_id?: string | null;
	caller_phone?: string | null;
	name?: string | null;
	created_from?: string | null;
	created_to?: string | null;
	status?: string | null;
	has_recording?: boolean | null;
	kind?: ActivityKind | null;
	direction?: ActivityDirection | null;
}

/**
 * One row in the unified activity list. `id` is a stable row id; `lead_id` /
 * `call_id` are nullable and tell the UI which detail/recording endpoint to call.
 * `has_recording` gates the recording button; the URL is fetched on demand.
 */
export interface ActivityListItem {
	phone_restricted?: boolean;
	id: string;
	kind: ActivityKind;
	lead_id: string | null;
	call_id: string | null;
	twilio_call_sid: string | null;
	direction: ActivityDirection | null;
	caller_phone: string | null;
	name: string | null;
	campaign_id: string | null;
	campaign_name: string | null;
	disposition_id: string | null;
	disposition_label: string | null;
	call_status: string | null;
	started_at: string | null;
	ended_at: string | null;
	has_recording: boolean;
	/** The scored call on the portal (`/dashboard/main?selected=`). Null until scored. */
	score_uuid: string | null;
	activity_at: string | null;
}

/** Paginated activity-list response (matches the wallet count+page envelope). */
export interface ActivityListResponse {
	statusCode: string;
	statusMessage: string;
	items?: ActivityListItem[];
	total?: number;
	totalPages?: number;
	currentPage?: number;
	limit?: number;
}

export interface ActivitySummary {
	ready_seconds: number;
	talk_seconds: number;
	active_seconds: number;
}

export interface ActivitySummaryResponse {
	statusCode: string;
	statusMessage: string;
	summary?: ActivitySummary;
}

/** One entry in a lead's audit timeline. */
export interface LeadEvent {
	id: string;
	event_type: string;
	detail: Record<string, unknown>;
	actor_user_id: string | null;
	created_at: string;
}

/**
 * The linked call's lifecycle (null when no call is linked). The recording is NOT
 * on this shape — fetch it separately via getLeadRecording, which mints a fresh
 * short-lived URL from the durable stored key (null = no recording yet / ever).
 */
export interface LeadCall {
	id: string;
	twilio_call_sid: string | null;
	caller_phone: string | null;
	status: string | null;
	started_at: string | null;
	answered_at: string | null;
	ended_at: string | null;
}

/** Full lead detail: the lead + its frozen snapshot, timeline, and call. */
export interface LeadDetailResponse {
	statusCode: string;
	statusMessage: string;
	lead?: {
		phone_restricted?: boolean;
		id: string;
		caller_phone: string | null;
		name: string | null;
		campaign_id: string | null;
		disposition_id: string | null;
		disposition_label: string | null;
		form_id: string | null;
		form_version: number | null;
		form_schema_snapshot: FormField[] | null;
		form_data: Record<string, unknown>;
		created_at: string;
		updated_at: string;
	};
	campaign_name?: string | null;
	events?: LeadEvent[];
	call?: LeadCall | null;
}

export interface RecordingResponse {
	statusCode: string;
	statusMessage: string;
	recording_url?: string | null;
}

/**
 * The caller's own activity — every lead AND every call (a call with no saved form
 * still appears, so its recording is reachable) — filtered + paginated, newest
 * first. Backend route is still /leads/list; the payload key is `items`.
 */
export const listActivity = (
	filters: ActivityFilters,
	limit: number,
	page: number
): Promise<ActivityListResponse> =>
	qsPost('/policyPrinter/dialer/leads/list', {filters, limit, page});

export const getActivitySummary = (
	startedAt: string,
	endedAt: string
): Promise<ActivitySummaryResponse> =>
	qsPost('/policyPrinter/dialer/activity/summary', {
		started_at: startedAt,
		ended_at: endedAt
	});

/** One latest activity record per caller, for the contact-oriented CRM view. */
export const listCrmContacts = (
	filters: ActivityFilters,
	limit: number,
	page: number,
	callbacksOnly = false
): Promise<ActivityListResponse> =>
	qsPost('/policyPrinter/dialer/crm/list', {
		filters,
		limit,
		page,
		callbacks_only: callbacksOnly
	});

/** Full detail for one of the caller's leads (owning-agent only). */
export const getLeadDetail = (
	leadId: string,
	config?: Pick<AxiosRequestConfig, 'signal' | 'timeout'>
): Promise<LeadDetailResponse> =>
	qsPost('/policyPrinter/dialer/lead/detail', {lead_id: leadId}, config);

/** The recording URL for one of the caller's leads (null = not available yet). */
export const getLeadRecording = (leadId: string): Promise<RecordingResponse> =>
	qsPost('/policyPrinter/dialer/lead/recording', {lead_id: leadId});

/**
 * The recording URL for one of the caller's calls — used by call-only activity rows
 * (no lead was saved). null = not available yet / none produced.
 */
export const getCallRecording = (callId: string): Promise<RecordingResponse> =>
	qsPost('/policyPrinter/dialer/call/recording', {call_id: callId});

/* -------------------------------------------------------------------------- */
/* Direct-dial returning-caller pull-up                                        */
/* -------------------------------------------------------------------------- */

/**
 * The full most-recent lead surfaced for a returning caller — the same shape as
 * lead/detail's `lead` + `campaign_name` + `call`, so the FE can drive LeadForm's
 * edit-in-place mode directly from it.
 */
export interface ReturningCallerLead {
	id: string;
	caller_phone: string | null;
	name: string | null;
	campaign_id: string | null;
	disposition_id: string | null;
	disposition_label: string | null;
	form_id: string | null;
	form_version: number | null;
	form_schema_snapshot: FormField[] | null;
	form_data: Record<string, unknown>;
	created_at: string;
	updated_at: string;
}

/** Returning-caller history for outbound calls. `most_recent_lead` (with its frozen
 * snapshot + answers) drives edit-in-place; `activity` is the prior leads+calls strip. */
export interface ReturningCallerResponse {
	statusCode: string;
	statusMessage: string;
	is_direct_dial?: boolean;
	most_recent_lead?: {
		lead: ReturningCallerLead;
		campaign_name: string | null;
		events: LeadEvent[];
		call: LeadCall | null;
	} | null;
	activity?: ActivityListItem[];
	total_matches?: number;
}

/**
 * Returning-caller pull-up for a live inbound call. The backend classifies the call
 * (direct-dial callback vs Retreaver-routed) and only returns prior history for a
 * direct dial. Owning-agent scoped. Empty history is a normal success.
 */
export const lookupReturningCaller = (
	callerPhone: string
): Promise<ReturningCallerResponse> =>
	qsPost('/policyPrinter/dialer/lead/returningCaller', {
		caller_phone: callerPhone
	});

/* -------------------------------------------------------------------------- */
/* Outbound leads — purchase orders (ENG-234 Subplan 02)                      */
/* -------------------------------------------------------------------------- */

/** Mirrors the backend's LeadCoverageType — the vendor spec's values, verbatim. */
export type LeadCoverageType = 'final_expense' | 'term_life';

/** `pending` / `denied` only on team-funded orders: waiting on, or refused by,
 *  the team's wallet owner. */
export type LeadPurchaseOrderStatus = 'pending' | 'active' | 'exhausted' | 'cancelled' | 'denied';

/** One row of policy_printer.lead_purchase_orders. `unit_price_cents` is the price
 *  this order was placed at and never changes; `states` are canonical 'us-xx'. */
export interface LeadPurchaseOrder {
	id: string;
	org_id: string;
	agent_id: string;
	user_id: string;
	campaign_id: string;
	status: LeadPurchaseOrderStatus;
	paused: boolean;
	/** 'HH:MM:SS' as pg returns a time column. */
	working_hours_start: string;
	working_hours_end: string;
	/** IANA name. */
	timezone: string;
	daily_cap: number;
	max_cap: number;
	states: string[];
	coverage_types: LeadCoverageType[];
	min_age: number | null;
	max_age: number | null;
	unit_price_cents: number;
	delivered_count: number;
	exhausted_at: string | null;
	cancelled_at: string | null;
	/** Team-funded order: the wallet owner who pays. null = the agent pays. */
	payer_user_id?: string | null;
	created_at: string;
	updated_at: string;
}

/** What the form submits for create/update. Hours are 'HH:MM'; states may be
 *  abbreviations or 'us-xx' — the backend normalises. */
export interface LeadOrderInput {
	working_hours_start: string;
	working_hours_end: string;
	timezone: string;
	daily_cap: number;
	max_cap: number;
	states: string[];
	coverage_types: LeadCoverageType[];
	min_age: number | null;
	max_age: number | null;
}

/** Licensed-vs-saved state difference for one order. Informational only. */
export interface LeadOrderStateMismatch {
	differs: boolean;
	selected_not_saved: string[];
	saved_not_selected: string[];
}

export interface LeadPurchaseOrderSummary {
	order: LeadPurchaseOrder;
	/** Delivered to THIS order since the 05:00 UTC lead-day boundary. */
	today_count: number;
	state_mismatch: LeadOrderStateMismatch;
}

/** Everything the Leads tab needs in one read. An existing order's price is ONLY
 *  `order.unit_price_cents`; `new_order_price_cents` is what the NEXT order would
 *  cost (null when the org has no default campaign, which also forces
 *  `can_create_order` false). */
export interface LeadOrderSummary {
	orders: LeadPurchaseOrderSummary[];
	new_order_price_cents: number | null;
	balance_cents: number;
	wallet_enabled: boolean;
	/** Pricing is configured. Independent of the SMS gate — see `sms_contact`. */
	can_create_order: boolean;
	licensed_states: string[];
	jurisdictions: LicensedJurisdiction[];
	/** The agent's lead-alert number, or null when none is on file (ENG-248). */
	sms_contact: SmsContactSummary | null;
	/** The team's wallet owner approves and pays for these orders: hide prices,
	 *  the balance and remaining spend. */
	team_funded?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Outbound leads — lead-alert SMS contact (ENG-248)                           */
/* -------------------------------------------------------------------------- */

/** The number on file. Never carries the code. `verified` false = a code has been
 *  texted (or an edit is pending) and must be entered before new orders. */
export interface SmsContactSummary {
	phone_number: string;
	verified: boolean;
	code_expires_at: string | null;
}

export interface SmsContactResponse {
	statusCode: string;
	statusMessage: string;
	sms_contact?: SmsContactSummary | null;
}

/** Put a number on file and text it a code. Also "edit" (a new number clears
 *  verification) and "resend" (same number, after a short cooldown). */
export const startSmsVerification = (
	phoneNumber: string
): Promise<SmsContactResponse> =>
	qsPost('/policyPrinter/outboundLeads/smsContact/start', {
		phone_number: phoneNumber
	});

export const verifySmsCode = (code: string): Promise<SmsContactResponse> =>
	qsPost('/policyPrinter/outboundLeads/smsContact/verify', {code});

export type LeadOrderResponse = {
	statusCode: string;
	statusMessage: string;
} & Partial<LeadOrderSummary>;

export interface LeadOrderMutationResponse {
	statusCode: string;
	statusMessage: string;
	order?: LeadPurchaseOrder;
}

/** Whether the Leads tab shows. False only for an agent on an agency-funded team
 *  billed by card (Whop); on a wallet-billed (Direct) team the wallet owner
 *  approves and pays for the agent's lead orders. Falls back to
 *  self_purchase_enabled (ENG-332) for a backend without the newer flag. */
export const fetchOutboundLeadsEnabled = async (): Promise<boolean> => {
	const res = await qsPost<{
		self_purchase_enabled?: boolean;
		outbound_leads_enabled?: boolean;
	}>('/policyPrinter/wallet/get');
	if (typeof res.outbound_leads_enabled === 'boolean') return res.outbound_leads_enabled;
	return res.self_purchase_enabled !== false;
};

export const fetchLeadOrder = (): Promise<LeadOrderResponse> =>
	qsPost('/policyPrinter/outboundLeads/order/get');

export const createLeadOrder = (
	input: LeadOrderInput
): Promise<LeadOrderMutationResponse> =>
	qsPost('/policyPrinter/outboundLeads/order/create', {...input});

export const updateLeadOrder = (
	orderId: string,
	input: LeadOrderInput
): Promise<LeadOrderMutationResponse> =>
	qsPost('/policyPrinter/outboundLeads/order/update', {
		order_id: orderId,
		...input
	});

export const setLeadOrderPaused = (
	orderId: string,
	paused: boolean
): Promise<LeadOrderMutationResponse> =>
	qsPost('/policyPrinter/outboundLeads/order/setPaused', {
		order_id: orderId,
		paused
	});

export const cancelLeadOrder = (
	orderId: string
): Promise<LeadOrderMutationResponse> =>
	qsPost('/policyPrinter/outboundLeads/order/cancel', {order_id: orderId});

/* -------------------------------------------------------------------------- */
/* Outbound leads — delivered leads (ENG-234 Subplan 05)                       */
/* -------------------------------------------------------------------------- */

/** Mirrors the backend's OutboundLeadStatus. `attempted` is stamped by the
 *  backend on an accepted click-to-call start; `refunded` by an admin. */
export type OutboundLeadStatus =
	| 'new'
	| 'attempted'
	| 'contacted'
	| 'no_answer'
	| 'not_interested'
	| 'sold'
	| 'refunded';

/** The outcomes an agent may set from the row's detail panel. */
export const AGENT_SETTABLE_LEAD_STATUSES: readonly OutboundLeadStatus[] = [
	'contacted',
	'no_answer',
	'not_interested',
	'sold'
];

/** One row of policy_printer.outbound_leads as the agent sees it. */
export interface OutboundLead {
	id: string;
	org_id: string;
	offer_id: string;
	vendor_id: string;
	campaign_id: string;
	purchase_order_id: string;
	agent_id: string;
	user_id: string;
	/** What THIS lead cost (the order's price at delivery). */
	price_cents: number;
	ledger_entry_id: string | null;
	first_name: string;
	last_name: string;
	/** E.164 */
	phone: string;
	email: string | null;
	address: string | null;
	city: string | null;
	/** Canonical 'us-xx'. */
	state: string;
	state_raw: string | null;
	zip: string;
	/** 'YYYY-MM-DD' */
	date_of_birth: string;
	age: number;
	coverage_type: LeadCoverageType;
	coverage_amount: number | null;
	trusted_form_url: string | null;
	raw_payload: Record<string, unknown>;
	status: OutboundLeadStatus;
	agent_note: string | null;
	acknowledged_at: string | null;
	first_called_at: string | null;
	last_called_at: string | null;
	/** Accepted call starts against this lead (backend-counted). */
	call_count: number;
	refunded_at: string | null;
	refund_ledger_entry_id: string | null;
	refund_reason: string | null;
	refunded_by: string | null;
	assigned_at: string;
	updated_at: string;
}

export interface PurchasedLeadsListResponse {
	statusCode: string;
	statusMessage: string;
	leads?: OutboundLead[];
	total?: number;
	totalPages?: number;
	currentPage?: number;
	limit?: number;
}

/** A direct delivery references its existing CRM record, without a purchase. */
export interface DirectDeliveredLead {
	kind: 'direct';
	id: string;
	first_name: string;
	last_name: string;
	phone: string;
	state: string | null;
	age: number | null;
	coverage_type: string | null;
	assigned_at: string;
	acknowledged_at: string | null;
	disposition_label: string | null;
	vendor_name: string;
	status: Exclude<OutboundLeadStatus, 'refunded'>;
	agent_note: string | null;
	call_count: number;
	first_called_at: string | null;
	last_called_at: string | null;
	updated_at: string;
	form_data: Record<string, unknown>;
}

export type DeliveredLead =
	| (OutboundLead & {kind?: 'purchased'})
	| DirectDeliveredLead;

export interface DeliveredLeadsListResponse
	extends Omit<PurchasedLeadsListResponse, 'leads'> {
	leads?: DeliveredLead[];
}

export interface PurchasedLeadResponse {
	statusCode: string;
	statusMessage: string;
	lead?: OutboundLead;
}

/** The slice the 30s pending poll returns — enough for the banner line. */
export type PendingLeadSummary = Pick<
	OutboundLead,
	'id' | 'first_name' | 'last_name' | 'state' | 'assigned_at'
> & {
	coverage_type: LeadCoverageType | null;
	/** Direct deliveries live in the CRM; purchased leads omit this marker. */
	kind?: 'direct';
};

export interface LeadFundingStatus {
	balance_cents: number;
	active_order_count: number;
	blocked_orders: {order_id: string; unit_price_cents: number}[];
}

export interface PendingPurchasedLeadsResponse {
	funding?: LeadFundingStatus | null;
	statusCode: string;
	statusMessage: string;
	count?: number;
	leads?: PendingLeadSummary[];
}

export const listPurchasedLeads = (params: {
	status?: OutboundLeadStatus;
	page: number;
	limit: number;
}): Promise<PurchasedLeadsListResponse> =>
	qsPost('/policyPrinter/outboundLeads/list', {...params});

/** The Leads page includes direct and purchased deliveries in the same filters. */
export const listDeliveredLeads = (params: {
	status?: OutboundLeadStatus;
	page: number;
	limit: number;
}): Promise<DeliveredLeadsListResponse> =>
	qsPost('/policyPrinter/outboundLeads/list', {...params, include_direct: true});

export const getPurchasedLead = (
	leadId: string
): Promise<PurchasedLeadResponse> =>
	qsPost('/policyPrinter/outboundLeads/lead/get', {lead_id: leadId});

/** `note` undefined leaves the saved note alone; '' clears it. */
export const setPurchasedLeadStatus = (
	leadId: string,
	status: OutboundLeadStatus,
	note?: string
): Promise<PurchasedLeadResponse> =>
	qsPost('/policyPrinter/outboundLeads/lead/setStatus', {
		lead_id: leadId,
		status,
		...(note === undefined ? {} : {note})
	});

export const setDeliveredLeadStatus = (
	leadId: string,
	status: OutboundLeadStatus,
	note?: string,
	kind?: 'direct' | 'purchased'
): Promise<Omit<PurchasedLeadResponse, 'lead'> & {lead?: DeliveredLead}> =>
	kind === 'direct'
		? qsPost('/policyPrinter/outboundLeads/lead/setStatus', {
				lead_id: leadId,
				kind: 'direct',
				status,
				...(note === undefined ? {} : {note})
			})
		: setPurchasedLeadStatus(leadId, status, note);

/** Unacknowledged leads for the new-lead banner. Hits the pre-RBAC liveness route
 *  on its own ~30s timer, like the credit poll. Never an error envelope. */
export const fetchPendingPurchasedLeads =
	(): Promise<PendingPurchasedLeadsResponse> =>
		qsPost('/policyPrinter/outboundLeads/pending');

/** Explicit ids acknowledge the displayed slice. Omitting ids is an explicit mark-all operation. */
export const acknowledgePurchasedLeads = (
	leadIds?: string[]
): Promise<{
	statusCode: string;
	statusMessage: string;
	acknowledged?: number;
}> =>
	qsPost(
		'/policyPrinter/outboundLeads/acknowledge',
		leadIds ? {lead_ids: leadIds} : {}
	);

/** Only the displayed CRM lead is acknowledged. Other CRM leads are a no-op. */
export const acknowledgeDirectLeads = (
	leadIds: string[]
): Promise<{
	statusCode: string;
	statusMessage: string;
	acknowledged?: number;
}> => qsPost('/policyPrinter/directLeads/acknowledge', {lead_ids: leadIds});

export interface CoachingStatus {
	booking_complete: boolean;
	/** AI-confirmed sales, capped at the feedback-call threshold of five. */
	ai_sales: number;
	server_time: string;
}
export const fetchCoachingStatus = (): Promise<{
	statusCode: string;
	coaching?: CoachingStatus | null;
}> => qsPost('/policyPrinter/dialer/coaching/status');

export const saveCoachingBooking = (): Promise<{
	statusCode: string;
	booking_complete?: boolean;
}> => qsPost('/policyPrinter/dialer/coaching/complete', {}, {timeout: 15_000});
