import {DEMO_ACME_MANAGER, isVerifiedDemoUser} from '@/demo/scope';
import {DemoSession} from '@/demo/Session';
/**
 * DialerSessionProvider — the shared, route-persistent dialer session.
 *
 * The Twilio `Device` (useDevice) and the presence heartbeat (useHeartbeat) MUST
 * outlive tab switches: they used to live inside the Dial page, so navigating to the
 * Activity tab unmounted Dial and destroyed the Device — silently dropping inbound
 * calls while the agent browsed history. Hoisting them here (mounted once, above the
 * <Routes>) keeps the Device + heartbeat alive for the whole authenticated session and
 * lets any page share exact outbound pending/ringback/cancel state.
 *
 * This owns ONLY what must be shared — the device, heartbeat, and the bootstrap
 * profile/campaigns/presence. Page-local UI state (wrap-up, dialpad input, ready
 * toggles, debug call) stays in the pages that use it.
 *
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode
} from 'react';
import {
	fetchDialerProfile,
	fetchMyBranding,
	fetchSelfPurchaseEnabled,
	resolveBrandingByHostnamePublic,
	setPresence as postPresence,
	type PresenceStatus,
	type PresenceResponse,
	getPresence,
	listCampaignRemainingCalls,
	listCampaigns,
	OUTBOUND_LIFECYCLE_VERSION,
	type DialerCampaign,
	type DialerPresence
} from '@/lib/api';
import {
	applyDocumentBranding,
	buildBrandingFromTeam,
	BLANK_BRANDING,
	getDialerBranding,
	isPlainBranding,
	setDynamicDialerBranding
} from '@/branding';
import {getUser} from '@/auth/session';
import {SESSION_BRAND_COOKIE, agencyBrandSelection, readSessionBrand, refreshSessionBrand} from '@/auth/sessionBranding';
import {createAudioPresence} from '@/presence/audioPresence';
import {MicrophonePausedDialog, type MicrophonePauseNotice} from '@/presence/MicrophonePausedDialog';
import type {SpeakerPauseState} from '@/presence/SpeakerUnavailableBanner';
import type {MicrophoneProblem} from '@/voice/VoiceTransport';
import {useDevice, type UseDeviceState} from '@/twilio/useDevice';
import {useHeartbeat, type HeartbeatState} from '@/presence/useHeartbeat';
import {useCreditNotification} from '@/presence/useCreditNotification';
import type {CreditNotification} from '@/lib/api';
import {readError} from '@/lib/errors';
import {useCoachingBooking} from '@/onboarding/useCoachingBooking';

export interface DialerSession {
	changePresence: (status: PresenceStatus) => Promise<PresenceResponse>;
	speakerPauseState: SpeakerPauseState;
	retrySpeakerPause: () => void;
	// --- bootstrap / gating ---
	profile: any;
	bookingRequired: boolean;
	completeBooking: () => Promise<void>;
	provisioned: boolean;
	/** True when an admin has reversibly blocked this agent's new dialer loads. */
	accessPaused: boolean;
	/** True once the bootstrap Promise.all resolved (profile !== null). */
	bootstrapped: boolean;
	/** Bootstrap (load) failure, if any. Action errors stay local to each page. */
	bootError: string | null;

	// --- campaigns (Dial toggles them; both pages read them) ---
	campaigns: DialerCampaign[];
	setCampaigns: React.Dispatch<React.SetStateAction<DialerCampaign[]>>;

	// --- presence (Dial mutates via API + setter; the heartbeat syncs it) ---
	presence: DialerPresence | null;
	setPresence: React.Dispatch<React.SetStateAction<DialerPresence | null>>;

	// --- the single live Device + heartbeat, exposed verbatim ---
	device: UseDeviceState;
	heartbeat: HeartbeatState;
	/** Oldest unacknowledged credit popup, from the dedicated slow poll (no longer on
	 *  the heartbeat). Null when there is nothing to show. */
	creditNotification: CreditNotification | null;

	// --- required per-tab audio check ---
	/** Calls stay unavailable until this tab's required echo check is confirmed. */
	audioCheckComplete: boolean;
	completeAudioCheck: () => void;

	// --- derived flags both pages need ---
	/** Live call, backend on_call flag, or Calls-page debug/wrap-up state. */
	onCall: boolean;
	/** Lets the Calls page include its local debug/wrap-up state in the shared gate. */
	setCallUiBusy: React.Dispatch<React.SetStateAction<boolean>>;
	/** Base gate for placing a call, WITHOUT the per-number check: provisioned &&
	 *  device registered && not on a call. Callers add normalizeDialInput + their own
	 *  in-flight guard. */
	canDialBase: boolean;

	// --- supervision (monitor / whisper) ---
	/** Backend-decided: this person has agents under them and a seat that can receive
	 *  a supervisor leg. Shows the Agents tab. */
	supervisionAvailable: boolean;
	/** A supervisor is whispering to THIS agent right now (from the heartbeat). */
	whisperNotice: {supervisorName: string} | null;

	// --- quoter (ENG-308) ---
	/** Backend-decided: the agent has the quoter add-on. Quote entry points render
	 *  disabled with an upsell when false; the backend gate is authoritative. */
	quoterAccess: boolean;

	// --- outbound leads (ENG-332) ---
	/** Backend-decided: false for an agent on an agency-funded team, which hides
	 *  the Leads tab. Defaults true until the wallet loads. */
	outboundLeadsAvailable: boolean;
}

export const DialerSessionContext = createContext<DialerSession | null>(null);

function useSessionBranding() {
	// Session identity is presentation only. Persist the resolved selection, and
	// refresh its assets without allowing a null result to choose another brand.
	useEffect(() => {
		let cancelled = false;
		const user = getUser();
		const scope = JSON.stringify([user?.user_id, user?.org_id]);
		const host = window.location.host;
		const resolveHost = async (hostname: string) => (await resolveBrandingByHostnamePublic(hostname, true))?.branding ?? null;
		const resolveTeam = async () => (await fetchMyBranding()).branding;
		const selection = readSessionBrand(localStorage.getItem(SESSION_BRAND_COOKIE) ?? undefined, scope, host);
		setDynamicDialerBranding(BLANK_BRANDING);
		applyDocumentBranding(isPlainBranding(), getDialerBranding());
		void (async () => {
			let source: 'host' | 'team' = selection?.source ?? 'host';
			let branding;
			if (user?.user_id === DEMO_ACME_MANAGER.user_id && user.org_id === DEMO_ACME_MANAGER.org_id) {
				// ENG-381: the Acme demo manager opens the shared PP dialer host; show her team's brand.
				source = 'team';
				branding = await resolveTeam();
			} else {
				// ENG-388: an agency invitee (custom_data.agency_team_id) gets their
				// agency even on the Policy Printer / EmberQA dialer host; everyone else
				// keeps the host-first pin. One request serves both uses.
				const mine = user ? resolveTeam() : Promise.resolve(null);
				const own = await mine.catch(() => null);
				if (agencyBrandSelection(own, selection, scope, host)) {
					source = 'team';
					branding = own;
				} else if (selection) {
					branding = await refreshSessionBrand(selection, resolveHost, () => mine);
				} else {
					localStorage.removeItem(SESSION_BRAND_COOKIE);
					branding = await resolveHost(host);
					// With no selected host identity, establish an explicit user identity.
					if (!branding) {
						source = 'team';
						branding = await mine;
					}
				}
			}
			if (cancelled || JSON.stringify([getUser()?.user_id, getUser()?.org_id]) !== scope) return;
			if (branding && user) localStorage.setItem(SESSION_BRAND_COOKIE, JSON.stringify({scope, host, source, url: branding.url}));
			setDynamicDialerBranding(branding ? buildBrandingFromTeam(branding) : selection ? BLANK_BRANDING : null);
			applyDocumentBranding(isPlainBranding(), getDialerBranding());
		})().catch(() => {
			if (cancelled) return;
			setDynamicDialerBranding(BLANK_BRANDING);
			applyDocumentBranding(isPlainBranding(), getDialerBranding());
		});
		return () => { cancelled = true; };
	}, []);

}

export function DialerSessionProvider({children}: {children: ReactNode}) {
 useSessionBranding();
 return isVerifiedDemoUser(getUser()) ? <DemoSession>{children}</DemoSession> : <LiveDialerSessionProvider>{children}</LiveDialerSessionProvider>;
}
function LiveDialerSessionProvider({children}: {children: ReactNode}) {
	const [profile, setProfile] = useState<any>(null);
	const [campaigns, setCampaigns] = useState<DialerCampaign[]>([]);
	const [presence, setPresence] = useState<DialerPresence | null>(null);
	const [bootError, setBootError] = useState<string | null>(null);
	const [audioCheckComplete, setAudioCheckComplete] = useState(false);
	const [callUiBusy, setCallUiBusy] = useState(false);
	const hadActiveCallRef = useRef(false);
	const [microphoneNotice, setMicrophoneNotice] = useState<MicrophonePauseNotice | null>(null);
	const audioPresence = useMemo(() => createAudioPresence(status => postPresence({status})), []);
	const [speakerPauseState, setSpeakerPauseState] = useState<SpeakerPauseState>(null);
	const speakerIncident = useRef(0);
	const pauseForSpeaker = useCallback(() => {
		const incident = ++speakerIncident.current;
		setSpeakerPauseState('pausing');
		void audioPresence.change('paused').then(response => {
			if (incident !== speakerIncident.current) return;
			if (response.presence) setPresence(response.presence);
			setSpeakerPauseState('paused');
		}).catch(() => {
			if (incident === speakerIncident.current) setSpeakerPauseState('failed');
		});
	}, [audioPresence]);
	useEffect(() => {
		if (speakerPauseState !== 'failed') return;
		const incident = speakerIncident.current;
		const timer = window.setTimeout(() => {
			if (incident === speakerIncident.current) pauseForSpeaker();
		}, 5000);
		return () => window.clearTimeout(timer);
	}, [speakerPauseState, pauseForSpeaker]);
	const microphoneIncident = useRef(0);
	const pauseForMicrophone = useCallback((reason: MicrophoneProblem) => {
		const incident = ++microphoneIncident.current;
		setMicrophoneNotice({reason, state: 'pausing'});
		void audioPresence.change('paused').then(response => {
			if (incident !== microphoneIncident.current) return;
			if (response.presence) setPresence(response.presence);
			setMicrophoneNotice({reason, state: 'paused'});
		}).catch(() => {
			if (incident === microphoneIncident.current) setMicrophoneNotice({reason, state: 'failed'});
		});
	}, [audioPresence]);
	useEffect(() => {
		if (microphoneNotice?.state !== 'failed') return;
		const incident = microphoneIncident.current;
		const timer = window.setTimeout(() => {
			if (incident === microphoneIncident.current) pauseForMicrophone(microphoneNotice.reason);
		}, 5000);
		return () => window.clearTimeout(timer);
	}, [microphoneNotice, pauseForMicrophone]);

	const accessPaused = Boolean(profile?.access_paused);
	const provisioned = Boolean(profile?.provisioned) && !accessPaused;
	const outboundLifecycleEnabled =
		Number(profile?.capabilities?.outbound_lifecycle_version ?? 0) >=
		OUTBOUND_LIFECYCLE_VERSION;

	// The single Device + heartbeat for the whole session. `enabled` gates both on
	// provisioning (profile loads async → both start disabled, enable once known).
	const device = useDevice({
		enabled: provisioned,
		participantEnabled: Number(profile?.capabilities?.call_participant_version ?? 0) >= 1,
		outboundLifecycleEnabled,
		onMicrophoneUnavailable: pauseForMicrophone,
		onSpeakerUnavailable: pauseForSpeaker
	});
	const changePresence = useCallback(async (status: PresenceStatus) => {
		const response = await audioPresence.change(status, device.armAudio);
		if (status === 'ready') {
			speakerIncident.current += 1;
			setSpeakerPauseState(null);
			microphoneIncident.current += 1;
			setMicrophoneNotice(null);
		}
		if (response.presence) setPresence(response.presence);
		return response;
	}, [audioPresence, device.armAudio]);
	// Wrap-up UI can stay open after a call ends; it must not defer the pause popup.
	const callInProgress =
		Boolean(device.supervision) ||
		Boolean(device.participant) ||
		Boolean(device.activeCall) ||
		Boolean(device.outboundStarting) ||
		Boolean(device.pendingOutbound) ||
		Boolean(presence?.on_call);
	const onCall = callInProgress || callUiBusy;
	const {bookingRequired, completeBooking} = useCoachingBooking({
		orgId: profile?.agent?.org_id ?? '',
		userId: profile?.agent?.user_id ?? '',
		enabled: provisioned,
		onCall
	});
	const heartbeat = useHeartbeat({
		enabled: provisioned,
		// Keep backend-computed availability at zero until the user confirms that
		// this tab's microphone and speaker work, and while booking is required
		// between calls. The Device stays registered so the
		// setup dialog can apply real input/output selections before confirmation.
		deviceStatus:
			audioCheckComplete && !device.microphoneBlocked && !device.speakerBlocked && (!bookingRequired || onCall)
				? device.deviceStatus
				: 'offline'
	});
	// Credit popups on their own slow poll (moved off the 5s heartbeat).
	const {creditNotification} = useCreditNotification({enabled: provisioned});

	const refreshCampaignRemainingCalls = useCallback(
		async (shouldSkip?: () => boolean) => {
			const usage = await listCampaignRemainingCalls();
			if (shouldSkip?.()) return;
			const usageByCampaign = new Map(
				(usage.campaigns ?? []).map((item) => [item.campaign_id, item])
			);
			setCampaigns((current) =>
				current.map((campaign) => {
					const campaignUsage = usageByCampaign.get(campaign.id);
					return campaignUsage
						? {
								...campaign,
								calls_used: campaignUsage.calls_used,
								calls_allotted: campaignUsage.calls_allotted,
								calls_remaining: campaignUsage.calls_remaining,
								calls_remaining_status: campaignUsage.calls_remaining_status,
								daily_cap: campaignUsage.daily_cap,
								daily_used: campaignUsage.daily_used,
								daily_remaining: campaignUsage.daily_remaining
							}
						: campaign;
				})
			);
		},
		[]
	);


	// Bootstrap: check access first on every tab load. A paused agent should not
	// continue into campaign/presence startup or initialize Twilio/heartbeat.
	useEffect(() => {
		let cancelled = false;
		fetchDialerProfile()
			.then(async (prof) => {
				if (cancelled) return;

				if (prof.access_paused) {
					setProfile(prof);
					setCampaigns([]);
					setPresence(null);
					return;
				}

				const [camps, pres] = await Promise.all([
					listCampaigns(),
					getPresence()
				]);
				if (cancelled) return;
				setProfile(prof);
				setCampaigns(camps?.campaigns ?? []);
				setPresence(pres?.presence ?? null);

				// Usage is deliberately best-effort and is not part of the bootstrap
				// Promise.all. A slow/unavailable Retreaver read must not block the dialer.
				void refreshCampaignRemainingCalls(() => cancelled).catch(() => {
					if (cancelled) return;
					setCampaigns((current) =>
						current.map((campaign) => ({
							...campaign,
							calls_remaining: null,
							calls_remaining_status: 'retreaver_unavailable',
							daily_cap: null,
							daily_used: null,
							daily_remaining: null
						}))
					);
				});
			})
			.catch((err) => {
				if (cancelled) return;
				setBootError(readError(err, 'Failed to load dialer'));
			});
		return () => {
			cancelled = true;
		};
	}, [refreshCampaignRemainingCalls]);

	// Retreaver updates its target cap as calls route. Re-read every campaign count
	// on the active -> ended edge so the dropdown and Go Ready hover show the latest
	// allowance without requiring a page refresh. A transient refresh failure keeps
	// the last known counts rather than replacing useful values with "Unavailable".
	useEffect(() => {
		const hasActiveCall = Boolean(device.activeCall);
		if (hadActiveCallRef.current && !hasActiveCall) {
			void refreshCampaignRemainingCalls().catch(() => undefined);
		}
		hadActiveCallRef.current = hasActiveCall;
	}, [device.activeCall, refreshCampaignRemainingCalls]);

	// Keep local presence in sync with what the heartbeat observes (on_call flipping,
	// another tab changing status, etc.) — moved from Dial.
	useEffect(() => {
		if (heartbeat.presence) setPresence(heartbeat.presence);
	}, [heartbeat.presence]);

	// The heartbeat also reports which carrier the server has this agent on, so an
	// administrator moving them reaches this running session (ENG-159 Subplan 08). The
	// softphone decides what to do with it — including doing nothing mid-call. Wired
	// here, not passed into useDevice as an option, because useDevice is declared FIRST
	// and the heartbeat already consumes device.deviceStatus: an option would be a
	// declaration cycle.
	const reportServerProvider = device.reportServerProvider;
	useEffect(() => {
		reportServerProvider(heartbeat.voiceProvider);
	}, [heartbeat.voiceProvider, reportServerProvider]);

	const canDialBase =
		!bookingRequired &&
		audioCheckComplete &&
		!device.microphoneBlocked &&
		!device.speakerBlocked &&
		provisioned &&
		outboundLifecycleEnabled &&
		device.deviceStatus === 'registered' &&
		!onCall;
	const supervisionAvailable =
		provisioned &&
		Number(profile?.capabilities?.supervision_version ?? 0) >= 1 &&
		profile?.supervision?.available === true;
	const whisperNotice = heartbeat.whisper;
	const quoterAccess =
		provisioned &&
		Number(profile?.capabilities?.quoter_version ?? 0) >= 1 &&
		profile?.quoter_access === true;
	const [selfPurchaseEnabled, setSelfPurchaseEnabled] = useState(true);
	useEffect(() => {
		if (!provisioned) return;
		let active = true;
		// A wallet load failure keeps the tab; the backend still gates orders.
		fetchSelfPurchaseEnabled()
			.then((enabled) => {
				if (active) setSelfPurchaseEnabled(enabled);
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [provisioned]);
	const outboundLeadsAvailable = selfPurchaseEnabled;

	const value = useMemo<DialerSession>(
		() => ({
			changePresence,
			speakerPauseState,
			retrySpeakerPause: pauseForSpeaker,
			profile,
			bookingRequired,
			completeBooking,
			provisioned,
			accessPaused,
			bootstrapped: profile !== null,
			bootError,
			campaigns,
			setCampaigns,
			presence,
			setPresence,
			device,
			heartbeat,
			creditNotification,
			audioCheckComplete,
			completeAudioCheck: () => setAudioCheckComplete(true),
			onCall,
			setCallUiBusy,
			canDialBase,
			supervisionAvailable,
			whisperNotice,
			quoterAccess,
			outboundLeadsAvailable
		}),
		[
			changePresence,
			speakerPauseState,
			pauseForSpeaker,
			profile,
			bookingRequired,
			completeBooking,
			provisioned,
			accessPaused,
			bootError,
			campaigns,
			presence,
			device,
			heartbeat,
			creditNotification,
			audioCheckComplete,
			onCall,
			canDialBase,
			supervisionAvailable,
			whisperNotice,
			quoterAccess,
			outboundLeadsAvailable
		]
	);

	return (
		<DialerSessionContext.Provider value={value}>
			<MicrophonePausedDialog notice={microphoneNotice} callInProgress={callInProgress}
				onDismiss={() => setMicrophoneNotice(null)}
				onRetry={() => {if (microphoneNotice) pauseForMicrophone(microphoneNotice.reason);}} />
			{children}
		</DialerSessionContext.Provider>
	);
}

/** ENG-308: quoter access for components that may render outside the provider
 *  (they simply read as locked there). */
export function useQuoterAccess(): boolean {
	return useContext(DialerSessionContext)?.quoterAccess ?? false;
}

export function useDialerSession(): DialerSession {
	const ctx = useContext(DialerSessionContext);
	if (!ctx) {
		throw new Error(
			'useDialerSession must be used inside <DialerSessionProvider>'
		);
	}
	return ctx;
}
