/**
 * useDevice — the browser softphone (Subplan 03; carrier-neutral since ENG-159
 * Subplan 05).
 *
 * Mints a voice access token, registers a `VoiceTransport` for whichever carrier the
 * BACKEND named in the token response, and AUTO-ANSWERS the inbound call Retreaver
 * bridged to this agent (Retreaver already selected a ready agent, so there's no
 * "accept?" step — the browser just picks up). It also:
 *   - reports the transport registration status (consumed by useHeartbeat so the
 *     backend's computeReady only routes when the client is actually 'registered'),
 *   - signals on_call=true on accept (the page releases it after lead wrap-up),
 *   - exposes the live call + mute/hold/hangup so the active-call UI can drive it.
 *
 * Outbound calls are REST-originated by the backend and arrive here as an exact
 * parent-SID-correlated incoming leg; this hook owns their pending state, local
 * ringback, and cancellation. Mic permission is requested up front because the
 * SDK needs it to answer. One transport per tab; cleaned up on unmount.
 *
 * ⚠️ Everything below the transport boundary is carrier-agnostic ON PURPOSE. The
 * outbound attempt state machine, call ownership, ringback, the answer tone, presence
 * posting and the caller-hangup notices are the bulk of this file and touch no SDK —
 * re-deriving them per provider would be large regression risk for zero benefit. Token
 * refresh and all audio plumbing live in the transport; see voice/VoiceTransport.ts.
 */

import {useCallback, useEffect, useRef, useState} from 'react';
import {
	authorizeCallParticipant,
	recordCallParticipant,
	cancelOutboundCall,
	getCurrentOutboundCall,
	getCurrentSupervision,
	startSupervision as startSupervisionApi,
	stopSupervision as stopSupervisionApi,
	switchSupervisionRole as switchSupervisionRoleApi,
	getVoiceProbeToken,
	getVoiceToken,
	postInboundCallAnswered,
	postInboundCallEnded,
	postInboundCallStart,
	postVoiceFallback,
	recordNetworkTest,
	setOnCall,
	setPresence,
	startEchoTestCall,
	startOutboundCall,
	type TwilioDeviceStatus
} from '@/lib/api';
import {readError} from '@/lib/errors';
import {TelnyxTransport} from '@/voice/TelnyxTransport';
import {TwilioTransport} from '@/voice/TwilioTransport';
import {runNetworkProbe} from '@/voice/networkProbe';
import {readWizardMarker, runNetworkWizard} from '@/voice/networkWizard';
import {shouldRebuildTransport} from '@/voice/providerSync';
import type {
	MicrophoneProblem,
	IncomingLeg,
	CallParticipantState,
	EchoTestState,
	SupervisionRole,
	SupervisionState,
	VoiceProvider,
	VoiceTransport
} from '@/voice/VoiceTransport';
import {
	claimIncomingOwner,
	clearActiveCallOwner,
	clearCallOwner
} from './callOwnership';
import {
	callerHangupMessage,
	type CallTerminalEvent
} from './callTermination';
import {
	matchesPendingOutbound,
	matchesStartingOutbound,
	readOutboundCallParameters,
	shouldApplyOutboundReconciliation,
	shouldIgnoreExplicitOutbound,
	type CallbackContact,
	type PendingOutboundCall,
	type StartOutboundOptions,
	type StartingOutboundCall
} from './outboundCallState';
import {InboundAnswerTone} from './inboundAnswerTone';
import {OutboundRingback} from './outboundRingback';
import {outboundHangupRemainingSeconds} from './outboundHangup';

export type {PendingOutboundCall} from './outboundCallState';

export interface ActiveCall {
	/** E.164 / SIP caller number from Twilio params (best-effort). For an OUTBOUND
	 *  call this is the number the agent dialed (the SDK's incoming `From` is the
	 *  agent DID, so we override it with the backend-supplied dialed number). */
	from: string;
	/** Parent Twilio CallSid — ties the lead (Subplan 04) back to dialer_calls. */
	callSid: string;
	/** Browser Client-leg CallSid, retained to ignore terminal events from stale legs. */
	clientCallSid?: string;
	/** Internal EmberQA campaign UUID carried on the inbound Client invite. Null for
	 * direct-DID and outbound calls that have no routed campaign attribution. */
	campaignId: string | null;
	/** Direct SIP can connect before the inboundStart attribution arrives. */
	campaignPending?: boolean;
	muted: boolean;
	/** Browser-side hold keeps the call connected while replacing the microphone
	 * with music and silencing caller playback for the agent. */
	held: boolean;
	holdPending: boolean;
	/** Retreaver call UUID from the SIP INVITE, present when the call arrived from
	 * a Retreaver buyer pointed directly at the agent's SIP URI (ENG-213). Null on
	 * TeXML-bridged, direct-DID, and outbound calls. */
	retreaverUuid: string | null;
	/** Epoch ms when the call connected — the UI derives the timer from this. */
	startedAt: number;
	/** 'inbound' (Retreaver-routed or a direct-dial callback) or 'outbound' (agent
	 *  originated via the dialpad). Both arrive at the Device as an incoming leg. */
	direction: 'inbound' | 'outbound';
	callbackContact?: CallbackContact;
}

export interface UseDeviceState {
	microphoneBlocked: boolean;
	speakerBlocked: boolean;
	participant: CallParticipantState | null;
	participantNotice: string | null;
	canAddParticipant: boolean;
	mergeParticipant: () => Promise<void>;
	endParticipant: () => Promise<void>;
	/**
	 * Supervision of ANOTHER agent's call from this browser (monitor / whisper).
	 * Non-null from Listen/Whisper until the leg ends; never sets `activeCall`.
	 * `supervisionNotice` carries the last terminal message.
	 */
	supervision: SupervisionState | null;
	supervisionNotice: string | null;
	/** Transport supports it and this browser is idle (no call, no added leg, no dial). */
	canSupervise: boolean;
	/** expect (exact session id) → backend reserves + dials → bind the returned leg id. */
	startSupervising: (target: {userId: string; name: string}, role: SupervisionRole) => Promise<void>;
	stopSupervising: () => Promise<void>;
	switchSupervisionRole: (role: SupervisionRole) => Promise<void>;
	deviceStatus: TwilioDeviceStatus;
	/** Non-null while a call is connected. */
	activeCall: ActiveCall | null;
	/** Live WebRTC round-trip time to Twilio, available during an active call. */
	twilioRttMs: number | null;
	/** HTTP response time to api.emberqa.com while no call is active. */
	apiPingMs: number | null;
	/** Last device/call error message, for surfacing in the UI. */
	error: string | null;
	/**
	 * The network wizard is running (ENG-159 Subplan 07). The ONLY thing it may put on
	 * screen is a neutral "Finding the best connection…" line — never a carrier name,
	 * never a network tier, and never a notice that a switch happened. The agent has no
	 * action to take on any of that, so surfacing it can only produce a support ticket
	 * about a system that is working correctly.
	 */
	networkChecking: boolean;
	/** Short-lived notice when a remote inbound caller ends the call. */
	callerHangupNotice: {id: number; message: string} | null;
	dismissCallerHangupNotice: () => void;
	/** REST start is in flight; it becomes pending once the exact parent SID exists. */
	outboundStarting: StartingOutboundCall | null;
	/** Exact parent-leg state while the customer is being called. */
	pendingOutbound: PendingOutboundCall | null;
	mute: (muted: boolean) => void;
	setHold: (held: boolean) => Promise<void>;
	hangup: () => void;
	/**
	 * Prime audio from a user gesture. Requests mic permission and resumes the
	 * Twilio SDK's AudioContext so the auto-answered call can play/capture audio
	 * without a per-call click. MUST be called synchronously from a click handler
	 * (e.g. the "Go ready" toggle). Resolves true once audio is armed.
	 */
	armAudio: () => Promise<boolean>;
	/** Start a shared outbound attempt and local ringback from the click gesture.
	 *  Optional lead IDs let the backend track purchased or direct deliveries. */
	startOutbound: (
		toNumber: string,
		options?: StartOutboundOptions
	) => Promise<void>;
	/** Stop the exact pending parent leg. Safe against answer/callback races. */
	cancelPendingOutbound: () => Promise<void>;
	/** Microphone currently selected for Twilio calls and local audio checks. */
	inputDeviceId: string;
	/** Speaker currently selected for Twilio calls and local audio checks. */
	outputDeviceId: string;
	setInputDevice: (deviceId: string) => Promise<void>;
	setOutputDevice: (deviceId: string) => Promise<void>;
	/**
	 * Tell the softphone which carrier the SERVER has this agent on (fed from the
	 * heartbeat). A mismatch with the live transport rebuilds it — that is how a switch
	 * made in the admin panel reaches a session that is already running, instead of
	 * waiting for the agent to happen to reload. No-ops while a call is up.
	 *
	 * Stable identity, safe to call on every beat.
	 */
	reportServerProvider: (provider: VoiceProvider | null) => void;
	/** The carrier the live transport was built for; null until the first token. */
	voiceProvider: VoiceProvider | null;
	/**
	 * The live audio test (Telnyx only; Twilio keeps the local echo test) can run now:
	 * registered, and nothing else on the line.
	 */
	liveEchoAvailable: boolean;
	/** Ring this browser with the live audio test. Resolves once the call is requested;
	 *  progress arrives on `onChange`. */
	startLiveEchoTest: (onChange: (state: EchoTestState) => void) => Promise<void>;
	cancelLiveEchoTest: () => void;
}

export interface UseDeviceOptions {
	/** Gate device setup until a session + provisioning exist. */
	enabled?: boolean;
	/** Backend capability gate. Inbound stays usable during a backend-first deploy,
	 * but outbound must not start against the legacy partial contract. */
	outboundLifecycleEnabled?: boolean;
	participantEnabled?: boolean;
	onMicrophoneUnavailable?: (reason: MicrophoneProblem) => void;
	onSpeakerUnavailable?: () => void;
}

export function useDevice({
	enabled = true,
	outboundLifecycleEnabled = false,
	participantEnabled = false,
	onMicrophoneUnavailable,
	onSpeakerUnavailable
}: UseDeviceOptions = {}): UseDeviceState {
	const [microphoneBlocked, setMicrophoneBlocked] = useState(true);
	const [speakerBlocked, setSpeakerBlocked] = useState(false);
	const speakerBlockedRef = useRef(false);
	const speakerProblemHandler = useRef(onSpeakerUnavailable);
	speakerProblemHandler.current = onSpeakerUnavailable;
	const reportSpeakerAvailability = useCallback((available: boolean) => {
		const wasBlocked = speakerBlockedRef.current;
		speakerBlockedRef.current = !available;
		setSpeakerBlocked(!available);
		if (available && wasBlocked) {
			setError(previous => previous?.startsWith('Your selected speaker') ? null : previous);
		}
		if (!available && !wasBlocked) speakerProblemHandler.current?.();
	}, []);
	const microphoneFailureVersion = useRef(0);
	const reportedMicrophoneProblem = useRef<MicrophoneProblem | null>(null);
	const microphoneProblemHandler = useRef(onMicrophoneUnavailable);
	microphoneProblemHandler.current = onMicrophoneUnavailable;
	const reportMicrophoneProblem = useCallback((reason: MicrophoneProblem) => {
		reportedMicrophoneProblem.current = reportedMicrophoneProblem.current === 'disconnected' ? 'disconnected' : reason;
		microphoneFailureVersion.current += 1;
		setMicrophoneBlocked(true);
		microphoneProblemHandler.current?.(reportedMicrophoneProblem.current);
	}, []);
	const [deviceStatus, setDeviceStatus] =
		useState<TwilioDeviceStatus>('offline');
	const [voiceProvider, setVoiceProvider] = useState<VoiceProvider | null>(null);
	const [activeCall, setActiveCall] = useState<ActiveCall | null>(null);
	const [participant, setParticipant] = useState<CallParticipantState | null>(null);
	const [participantNotice, setParticipantNotice] = useState<string | null>(null);
	const participantRef = useRef<CallParticipantState | null>(null);
	const participantAudit = useRef<{parent: string; attemptId: string; sequence: number; requested: boolean; authorized: boolean} | null>(null);
	const participantWrites = useRef<Promise<void>>(Promise.resolve());
	const [supervision, setSupervision] = useState<SupervisionState | null>(null);
	const [supervisionNotice, setSupervisionNotice] = useState<string | null>(null);
	const [twilioRttMs, setTwilioRttMs] = useState<number | null>(null);
	const [apiPingMs, setApiPingMs] = useState<number | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [callerHangupNotice, setCallerHangupNotice] = useState<{
		id: number;
		message: string;
	} | null>(null);
	const [outboundStarting, setOutboundStarting] =
		useState<StartingOutboundCall | null>(null);
	const [pendingOutbound, setPendingOutbound] =
		useState<PendingOutboundCall | null>(null);
	const [inputDeviceId, setInputDeviceId] = useState('default');
	const [outputDeviceId, setOutputDeviceId] = useState('default');
	/** The one thing the network wizard is allowed to put on screen (Subplan 07). It
	 *  drives a neutral "Finding the best connection…" line and nothing else — no carrier
	 *  name, no tier, no notice that a switch happened. */
	const [networkChecking, setNetworkChecking] = useState(false);
	/**
	 * Bumped when the wizard moves this agent AFTER the softphone is already up (the
	 * network-change demotion path). It is in the setup effect's dependency array, so a
	 * bump tears the transport down and rebuilds it against a freshly-minted token for the
	 * new carrier — reusing the cleanup that already exists rather than hand-rolling a
	 * second teardown that would drift from it.
	 */
	const [voiceEpoch, setVoiceEpoch] = useState(0);

	/**
	 * Which carrier the LIVE transport was actually built against. Compared with what the
	 * server reports on each heartbeat to notice a switch made outside this browser (an
	 * administrator moving the agent in the EmberQA panel).
	 *
	 * Hook-scoped rather than effect-scoped like `activeVoice`, because the comparison is
	 * driven from outside the setup effect — the effect is precisely what it needs to
	 * restart.
	 */
	const builtVoiceProviderRef = useRef<VoiceProvider | null>(null);

	const transportRef = useRef<VoiceTransport | null>(null);
	const callRef = useRef<IncomingLeg | null>(null);
	const connectedCallTimingRef = useRef(
		new WeakMap<IncomingLeg, {
			direction: 'inbound' | 'outbound';
			startedAt: number;
		}>()
	);
	// Server-resolved campaign for a direct-SIP inbound leg, keyed by legId. The
	// inboundStart response can land on either side of the accept event; this buffer
	// is the pre-accept landing spot (accept reads it), the setActiveCall merge is
	// the post-accept one. Entries are dropped when the leg clears.
	const inboundCampaignByLegRef = useRef(new Map<string, string | null>());
	const locallyEndedCallRef = useRef<IncomingLeg | null>(null);
	const callerHangupNoticeIdRef = useRef(0);
	const callerHangupNoticeTimerRef = useRef<number | null>(null);
	const outboundStartingRef = useRef<StartingOutboundCall | null>(null);
	const pendingOutboundRef = useRef<PendingOutboundCall | null>(null);
	const inputDeviceIdRef = useRef('default');
	const outputDeviceIdRef = useRef('default');
	const ringbackRef = useRef<OutboundRingback | null>(null);
	const answerToneRef = useRef<InboundAnswerTone | null>(null);
	const outboundReconcileSequenceRef = useRef(0);
	/** True while the transport is holding the call. Mirrors the old controller ref. */
	const heldRef = useRef(false);
	const holdTransitionRef = useRef(false);
	const preHoldMutedRef = useRef<boolean | null>(null);

	/**
	 * The server says this agent is on a different carrier than the transport we built —
	 * rebuild against the right one.
	 *
	 * This is how an ADMIN switch reaches a running dialer. Without it, an agent whose
	 * network was moved in the admin panel keeps a softphone registered on the carrier
	 * they just left: their DID has moved, Retreaver has been re-pointed at it, and the
	 * bridge has nobody to hand the call to. The backend pauses them at the moment of the
	 * switch to close that window immediately; this is what makes going Ready again safe.
	 *
	 * NEVER MID-CALL — a rebuild tears the transport down, which would drop the very call
	 * the switch was forbidden from interrupting. Nothing is queued: the heartbeat repeats
	 * this every ~5s, so the mismatch is simply noticed again once the call ends. A
	 * repeating signal needs no pending state, and pending state is how you end up
	 * rebuilding against a carrier that has since changed again.
	 *
	 * The ref is updated optimistically so the beats landing during the rebuild do not
	 * each bump the epoch again.
	 */
	const reportServerProvider = useCallback(
		(provider: VoiceProvider | null): void => {
			const shouldRebuild = shouldRebuildTransport({
				built: builtVoiceProviderRef.current,
				reported: provider,
				hasActiveCall: callRef.current !== null
			});
			if (!shouldRebuild || !provider) return;
			builtVoiceProviderRef.current = provider;
			setVoiceEpoch((epoch) => epoch + 1);
		},
		[]
	);

	const dismissCallerHangupNotice = useCallback(() => {
		if (callerHangupNoticeTimerRef.current !== null) {
			window.clearTimeout(callerHangupNoticeTimerRef.current);
			callerHangupNoticeTimerRef.current = null;
		}
		setCallerHangupNotice(null);
	}, []);

	const showCallerHangupNotice = useCallback((message: string) => {
		if (callerHangupNoticeTimerRef.current !== null) {
			window.clearTimeout(callerHangupNoticeTimerRef.current);
		}
		callerHangupNoticeIdRef.current += 1;
		const id = callerHangupNoticeIdRef.current;
		setCallerHangupNotice({id, message});
		callerHangupNoticeTimerRef.current = window.setTimeout(() => {
			callerHangupNoticeTimerRef.current = null;
			setCallerHangupNotice((current) => (current?.id === id ? null : current));
		}, CALLER_HANGUP_NOTICE_MS);
	}, []);

	const updatePendingOutbound = useCallback(
		(next: PendingOutboundCall | null) => {
			pendingOutboundRef.current = next;
			setPendingOutbound(next);
		},
		[]
	);

	const updateOutboundStarting = useCallback(
		(next: StartingOutboundCall | null) => {
			outboundStartingRef.current = next;
			setOutboundStarting(next);
		},
		[]
	);

	const clearHoldAudio = useCallback(async (): Promise<void> => {
		const wasHeld = heldRef.current;
		heldRef.current = false;
		holdTransitionRef.current = false;
		preHoldMutedRef.current = null;
		if (!wasHeld) return;
		try {
			await transportRef.current?.stopHold();
		} catch {
			// The call is already ending; transport.destroy() is the final cleanup boundary.
		}
	}, []);

	const mute = useCallback((muted: boolean) => {
		const call = callRef.current;
		if (!call || heldRef.current || holdTransitionRef.current) return;
		call.mute(muted);
		setActiveCall((prev) => (prev ? {...prev, muted} : prev));
	}, []);

	const setHold = useCallback(async (held: boolean): Promise<void> => {
		if (participantRef.current) throw new Error('End the added call before changing hold.');
		const call = callRef.current;
		const transport = transportRef.current;
		if (!call || !transport) {
			throw new Error('There is no active call to place on hold.');
		}
		if (holdTransitionRef.current) return;

		const updateOwnedCall = (patch: Partial<ActiveCall>) => {
			setActiveCall((current) =>
				callRef.current === call && current ? {...current, ...patch} : current
			);
		};

		if (held) {
			if (heldRef.current) return;
			holdTransitionRef.current = true;
			setError(null);
			updateOwnedCall({holdPending: true});

			const wasMuted = call.isMuted();
			preHoldMutedRef.current = wasMuted;
			// Mute applies after processing, so it must be off for the generated music
			// stream to reach the carrier. The prior state is restored on Resume.
			call.mute(false);
			updateOwnedCall({muted: false});

			try {
				heldRef.current = true;
				await transport.startHold();
				if (callRef.current !== call || !heldRef.current) {
					await transport.stopHold().catch(() => undefined);
					heldRef.current = false;
					return;
				}
				updateOwnedCall({held: true, holdPending: false});
			} catch (holdError) {
				heldRef.current = false;
				await transport.stopHold().catch(() => undefined);
				if (callRef.current === call) {
					call.mute(wasMuted);
					updateOwnedCall({
						held: false,
						holdPending: false,
						muted: wasMuted
					});
					setError(
						holdError instanceof Error
							? holdError.message
							: 'Could not start hold music'
					);
				}
				throw holdError;
			} finally {
				holdTransitionRef.current = false;
			}
			return;
		}

		if (!heldRef.current) return;
		holdTransitionRef.current = true;
		setError(null);
		updateOwnedCall({holdPending: true});
		try {
			await transport.stopHold();
			if (callRef.current !== call || !heldRef.current) {
				return;
			}
			heldRef.current = false;
			const restoreMuted = preHoldMutedRef.current ?? false;
			preHoldMutedRef.current = null;
			call.mute(restoreMuted);
			updateOwnedCall({
				held: false,
				holdPending: false,
				muted: restoreMuted
			});
		} catch (resumeError) {
			if (callRef.current === call) {
				updateOwnedCall({held: true, holdPending: false});
				setError(
					resumeError instanceof Error
						? resumeError.message
						: 'Could not resume call audio'
				);
			}
			throw resumeError;
		} finally {
			holdTransitionRef.current = false;
		}
	}, []);

	const hangup = useCallback(() => {
		const call = callRef.current;
		if (!call) return;
		const timing = connectedCallTimingRef.current.get(call);
		if (timing && outboundHangupRemainingSeconds(timing) > 0) return;
		locallyEndedCallRef.current = call;
		call.disconnect();
	}, []);

	const setInputDevice = useCallback(
		async (deviceId: string): Promise<void> => {
			const transport = transportRef.current;
			if (!transport) {
				throw new Error('Softphone audio is not ready yet.');
			}
			await transport.setInputDevice(deviceId);
			reportedMicrophoneProblem.current = null;
			setMicrophoneBlocked(false);
			setError(null);
			inputDeviceIdRef.current = deviceId;
			setInputDeviceId(deviceId);
		},
		[]
	);

	const setOutputDevice = useCallback(
		async (deviceId: string): Promise<void> => {
			const transport = transportRef.current;
			if (!transport) {
				throw new Error('Softphone audio is not ready yet.');
			}
			await transport.setOutputDevice(deviceId);
			outputDeviceIdRef.current = deviceId;
			setOutputDeviceId(deviceId);
			// The local ringback and answer tone are our own graphs, not the carrier's,
			// so they follow the selection independently on both providers.
			ringbackRef.current?.setOutputDevice(deviceId);
			answerToneRef.current?.setOutputDevice(deviceId);
		},
		[]
	);

	const armAnswerTone = useCallback(() => {
		const tone = answerToneRef.current ?? new InboundAnswerTone();
		answerToneRef.current = tone;
		tone.arm(outputDeviceIdRef.current);
	}, []);

	// Prime audio from a user gesture. The dialer auto-answers, so there's no
	// per-call click to satisfy the browser's autoplay policy — we pre-arm here
	// on the "Go ready" toggle. Telnyx verifies its retained microphone; only Twilio
	// needs a temporary permission probe. Playback priming must never block Ready.
	const armAudio = useCallback(async (): Promise<boolean> => {
		if (speakerBlockedRef.current) {
			setError('Your selected speaker is unavailable. Restore it in Audio Setup before going Ready.');
			return false;
		}
		// This must happen before the first await so audio.play() is called directly
		// inside the Ready-button gesture. It is a separate local graph and never
		// replaces or delays Twilio's microphone or speaker streams.
		armAnswerTone();
		const failureVersion = microphoneFailureVersion.current;
		const transport = transportRef.current;
		if (!transport) {
			setError('Softphone audio is not ready yet.');
			return false;
		}

		try {
			if (transport.provider === 'twilio') {
				const selectedInputDeviceId = inputDeviceIdRef.current;
				const stream = await navigator.mediaDevices.getUserMedia({
					audio: selectedInputDeviceId === 'default'
						? true : {deviceId: {exact: selectedInputDeviceId}}
				});
				stream.getTracks().forEach(t => t.stop());
			}
			await transport.armAudio();
		} catch (error) {
			setError(micErrorMessage(error));
			reportMicrophoneProblem('unavailable');
			return false;
		}

		if (speakerBlockedRef.current) {
			setError('Your selected speaker disconnected. Restore it in Audio Setup before going Ready.');
			return false;
		}
		if (failureVersion !== microphoneFailureVersion.current || transport !== transportRef.current) return false;
		reportedMicrophoneProblem.current = null;
		setMicrophoneBlocked(false);
		setError(null);
		return true;
	}, [armAnswerTone, reportMicrophoneProblem]);

	const stopRingback = useCallback(() => {
		ringbackRef.current?.stop();
		ringbackRef.current = null;
	}, []);

	const ensureRingback = useCallback(() => {
		if (ringbackRef.current) return;
		const ringback = new OutboundRingback();
		ringbackRef.current = ringback;
		ringback.start(outputDeviceIdRef.current);
	}, []);

	const onParticipantChange = useCallback((state: CallParticipantState) => {
		const terminal = state.phase === 'completed' || state.phase === 'failed';
		participantRef.current = terminal ? null : state;
		setParticipant(terminal ? null : state);
		if (!['preparing', 'dialing', 'ringing'].includes(state.phase)) stopRingback();
		if (terminal) setParticipantNotice(state.message ?? 'Original call resumed.');
		const owner = participantAudit.current;
		if (!owner || !owner.requested || owner.attemptId !== state.attemptId || ['preparing', 'merging', 'ending'].includes(state.phase)) return;
		const event = {
			parent_call_sid: owner.parent, attempt_id: owner.attemptId, sequence: ++owner.sequence,
			status: state.phase as Parameters<typeof recordCallParticipant>[0]['status'],
			browser_call_id: state.attemptId, telnyx_leg_id: state.legId, telnyx_session_id: state.sessionId
		};
		participantWrites.current = participantWrites.current.catch(() => undefined).then(async () => {
			const save = async () => {
				const response = await recordCallParticipant(event);
				// A denied authorization has no reservation to close.
				if (response.statusCode !== 'SP100' && owner.authorized) throw new Error(response.statusMessage);
			};
			try { await save(); }
			catch {
				try { await save(); }
				catch { setError('Call audio is unchanged, but the added-call status could not be saved.'); }
			}
		});
	}, [stopRingback]);

	const addParticipant = useCallback(async (to: string) => {
		const transport = transportRef.current;
		if (!participantEnabled || !transport?.startParticipant || !activeCall || participantRef.current ||
			activeCall.held || activeCall.holdPending || activeCall.muted || holdTransitionRef.current) {
			throw new Error('Resume and unmute the current call before adding a person.');
		}
		const attemptId = crypto.randomUUID();
		const priorWrites = participantWrites.current;
		const audit = {parent: activeCall.callSid, attemptId, sequence: 0, requested: false, authorized: false};
		participantAudit.current = audit;
		setParticipantNotice(null);
		setError(null);
		ensureRingback();
		try {
			await transport.startParticipant({attemptId, to, authorize: async () => {
				await priorWrites;
				audit.requested = true;
				const result = await authorizeCallParticipant(activeCall.callSid, attemptId, to);
				if (result.statusCode !== 'SP100' || !result.participant) throw new Error(result.statusMessage || 'Could not prepare the added call');
				audit.authorized = true;
				return result.participant;
			}});
		} catch (error) {
			stopRingback();
			throw error;
		}
	}, [activeCall, participantEnabled, ensureRingback, stopRingback]);

	/** The session this browser started and has not yet stopped. */
	const supervisionSessionRef = useRef<string | null>(null);
 const cleanupSupervision = useCallback(async (sessionId: string) => {
  const result = await stopSupervisionApi(sessionId);
  if (result.statusCode !== 'SP100' && result.statusCode !== 'SP105') throw new Error(result.statusMessage || 'Could not stop supervising');
  if (supervisionSessionRef.current === sessionId) {
   supervisionSessionRef.current = null;
   setSupervision(null);
   setSupervisionNotice('Supervision ended.');
  }
 }, []);
 const onSupervisionChange = useCallback((state: SupervisionState) => {
  const terminal = state.phase === 'ended' || state.phase === 'failed';
  if (terminal && supervisionSessionRef.current === state.sessionId) {
   setSupervision({...state, phase: 'ending'});
   void cleanupSupervision(state.sessionId).catch(error => {
    setSupervisionNotice(readError(error, 'Cleanup failed. Retry Stop.'));
   });
  } else {
   setSupervision(terminal ? null : state);
   setSupervisionNotice(terminal ? state.message ?? 'Supervision ended.' : null);
  }
 }, [cleanupSupervision]);

	const startSupervising = useCallback(async (target: {userId: string; name: string}, role: SupervisionRole) => {
		const transport = transportRef.current;
		if (!transport?.expectSupervision) throw new Error('Supervision is not available on this connection.');
		if (activeCall || participantRef.current || outboundStartingRef.current || pendingOutboundRef.current || supervisionSessionRef.current) {
			throw new Error('End your current call before supervising.');
		}
		const sessionId = crypto.randomUUID();
		setSupervisionNotice(null);
		setError(null);
		// Arm the exact match BEFORE the backend can dial.
		transport.expectSupervision({sessionId, role, targetName: target.name});
		supervisionSessionRef.current = sessionId;
		try {
			const result = await startSupervisionApi({session_id: sessionId, target_user_id: target.userId, role});
			if (result.statusCode !== 'SP100' || !result.session) throw new Error(result.statusMessage || 'Could not join the call');
			if (supervisionSessionRef.current !== sessionId) {
    await cleanupSupervision(sessionId);
    return;
   }
   if (result.session.supervisor_call_control_id) transport.bindSupervisorLeg?.(result.session.supervisor_call_control_id);
		} catch (error) {
			// Start may have succeeded even when its response was lost. Keep the
            // request id available for backend cleanup.
            transport.cancelSupervision?.();
            // A lost response can still mean Dial succeeded. Reconcile by our request id.
            void cleanupSupervision(sessionId).catch(() => undefined);
			throw new Error(readError(error, 'Could not join the call'));
		}
	}, [activeCall, cleanupSupervision]);

 const stopSupervising = useCallback(async () => {
  const sessionId = supervisionSessionRef.current;
  let localError: unknown;
  try { await transportRef.current?.endSupervision?.(); } catch (error) { localError = error; }
  if (!sessionId) { if (localError) throw localError; return; }
  try {
   await cleanupSupervision(sessionId);
   // Retry local cleanup after carrier termination if the first SDK attempt failed.
   if (localError) await transportRef.current?.endSupervision?.();
  } catch (error) {
   supervisionSessionRef.current = sessionId;
   setSupervision(current => current ? {...current, phase: 'ending'} : {sessionId, role: 'monitor', phase: 'ending', headersSeen: false});
   setError(readError(error, 'Could not stop supervising. Retry Stop.'));
   throw error;
  }
 }, [cleanupSupervision]);

	const startLiveEchoTest = useCallback(async (onChange: (state: EchoTestState) => void) => {
		const transport = transportRef.current;
		if (!transport?.expectEchoTest) throw new Error('The live audio test is not available on this connection.');
		if (callRef.current || participantRef.current || outboundStartingRef.current || pendingOutboundRef.current || supervisionSessionRef.current) {
			throw new Error('End your current call before testing audio.');
		}
		const testId = crypto.randomUUID();
		// Arm the exact match BEFORE the backend can dial.
		await transport.expectEchoTest(testId, onChange);
		try {
			const result = await startEchoTestCall(testId);
			if (result.statusCode !== 'SP100') throw new Error(result.statusMessage || 'Could not start the audio test call');
			if (result.caller_number) transport.bindEchoCallerNumber?.(result.caller_number);
		} catch (error) {
			transport.cancelEchoTest?.();
			throw new Error(readError(error, 'Could not start the audio test call'));
		}
	}, []);

	const cancelLiveEchoTest = useCallback(() => {
		transportRef.current?.cancelEchoTest?.();
	}, []);

	const switchSupervisionRole = useCallback(async (role: SupervisionRole) => {
		const sessionId = supervisionSessionRef.current;
		if (!sessionId) return;
		const result = await switchSupervisionRoleApi(sessionId, role);
		if (result.statusCode !== 'SP100') throw new Error(result.statusMessage || 'Could not switch role');
		transportRef.current?.setSupervisionRole?.(role);
	}, []);

	const mergeParticipant = useCallback(async () => {
		try { await transportRef.current?.mergeParticipant?.(); }
		catch (error) { setError(error instanceof Error ? error.message : 'Could not merge calls'); throw error; }
	}, []);
	const endParticipant = useCallback(async () => {
		try { await transportRef.current?.endParticipant?.(); }
		catch (error) { setError(error instanceof Error ? error.message : 'Could not end the added call'); throw error; }
	}, []);

	const clearOutboundAttempt = useCallback(() => {
		// Invalidate any status request that started before this clear. Its response
		// must not recreate a canceled/answered attempt or overwrite the next call.
		outboundReconcileSequenceRef.current += 1;
		stopRingback();
		updatePendingOutbound(null);
		updateOutboundStarting(null);
		clearStoredOutboundAttempt();
	}, [stopRingback, updateOutboundStarting, updatePendingOutbound]);

	const reconcileAuthoritativeOutbound = useCallback(
		async (attemptId?: string | null): Promise<PendingOutboundCall | null> => {
			const requestAttemptId =
				attemptId ||
				pendingOutboundRef.current?.attemptId ||
				outboundStartingRef.current?.attemptId;
			if (!requestAttemptId) return null;

			const requestSequence = ++outboundReconcileSequenceRef.current;
			const res = await getCurrentOutboundCall(requestAttemptId);
			const currentStarting = outboundStartingRef.current;
			const currentPending = pendingOutboundRef.current;
			if (
				!shouldApplyOutboundReconciliation(
					requestAttemptId,
					res.attempt_id,
					requestSequence,
					outboundReconcileSequenceRef.current,
					currentPending,
					currentStarting
				)
			) {
				return null;
			}
			if (res.statusCode !== 'SP100' || !res.state) {
				throw new Error(res.statusMessage || 'Could not confirm call status');
			}

			if (res.state === 'starting' && res.owned) {
				const recoveredAttemptId = res.attempt_id || requestAttemptId;
				if (!recoveredAttemptId) {
					throw new Error(
						'Backend returned a starting call without an attempt id'
					);
				}
				updateOutboundStarting({
					attemptId: recoveredAttemptId,
					toNumber: currentStarting?.toNumber || 'Unknown number',
					startedAt: currentStarting?.startedAt ?? Date.now(),
					canceling: currentStarting?.canceling ?? false,
					reconciling: false,
					callbackContact: currentStarting?.callbackContact
				});
				return null;
			}

			if (
				(res.state === 'ringing' || res.state === 'active') &&
				res.owned &&
				res.call_sid
			) {
				const recoveredAttemptId = res.attempt_id || requestAttemptId;
				if (!recoveredAttemptId) {
					throw new Error(
						'Backend returned an outbound call without an attempt id'
					);
				}
				const pending: PendingOutboundCall = {
					attemptId: recoveredAttemptId,
					callSid: res.call_sid,
					toNumber:
						res.to_number ||
						currentPending?.toNumber ||
						currentStarting?.toNumber ||
						'Unknown number',
					startedAt:
						(res.started_at ? Date.parse(res.started_at) : Number.NaN) ||
						currentPending?.startedAt ||
						currentStarting?.startedAt ||
						Date.now(),
					canceling: currentPending?.canceling ?? false,
					reconciling: false,
					callbackContact:
						currentPending?.callbackContact ?? currentStarting?.callbackContact
				};
				updateOutboundStarting(null);
				updatePendingOutbound(pending);
				if (res.state === 'active' || pending.canceling) stopRingback();
				else ensureRingback();
				return pending;
			}

			clearOutboundAttempt();
			return null;
		},
		[
			clearOutboundAttempt,
			ensureRingback,
			stopRingback,
			updateOutboundStarting,
			updatePendingOutbound
		]
	);

	const startOutbound = useCallback(
		async (
			toNumber: string,
			options?: StartOutboundOptions
		): Promise<void> => {
			if (participantRef.current) throw new Error('End the added call before dialing another person.');
			if (
				callRef.current &&
				!options?.outboundLeadId &&
				!options?.directLeadId &&
				!options?.callbackContact
			) {
				await addParticipant(toNumber);
				return;
			}
			if (!outboundLifecycleEnabled) {
				throw new Error(
					'Outbound calling is waiting for the required backend update.'
				);
			}
			if (
				outboundStartingRef.current ||
				pendingOutboundRef.current ||
				callRef.current
			) {
				throw new Error('Another call is already in progress.');
			}

			void armAudio();
			ensureRingback();
			const attemptId = newOutboundAttemptId();
			const outboundLeadId = options?.outboundLeadId ?? null;
			const directLeadId = options?.directLeadId ?? null;
			const starting: StartingOutboundCall = {
				attemptId,
				toNumber,
				startedAt: Date.now(),
				canceling: false,
				reconciling: false,
				outboundLeadId,
				directLeadId,
				callbackContact: options?.callbackContact
			};
			updateOutboundStarting(starting);
			storeOutboundAttempt(starting);
			setError(null);

			try {
				const res = await startOutboundCall(
					toNumber,
					attemptId,
					outboundLeadId,
					directLeadId
				);
				const currentAttempt =
					outboundStartingRef.current as StartingOutboundCall | null;
				if (!currentAttempt || currentAttempt.attemptId !== attemptId) return;
				if (res.statusCode !== 'SP100') {
					clearOutboundAttempt();
					throw new DefinitiveOutboundStartError(
						res.statusMessage || 'Could not place the call'
					);
				}
				if (!res.call_sid) {
					throw new AmbiguousOutboundStartError(
						res.statusMessage ||
							'The call started without returning its call id'
					);
				}
				updatePendingOutbound({
					attemptId: res.attempt_id || attemptId,
					callSid: res.call_sid,
					toNumber,
					startedAt: Date.now(),
					canceling: currentAttempt.canceling,
				reconciling: false,
				callbackContact: currentAttempt.callbackContact
				});
				updateOutboundStarting(null);
			} catch (err) {
				const currentAttempt =
					outboundStartingRef.current as StartingOutboundCall | null;
				const currentPending =
					pendingOutboundRef.current as PendingOutboundCall | null;
				if (
					currentAttempt?.attemptId !== attemptId &&
					currentPending?.attemptId !== attemptId
				) {
					return;
				}
				const backendResponded = Boolean(
					(err as {response?: unknown} | null)?.response
				);
				if (
					(backendResponded || err instanceof DefinitiveOutboundStartError) &&
					!(err instanceof AmbiguousOutboundStartError)
				) {
					clearOutboundAttempt();
					const message =
						err instanceof Error ? err.message : 'Could not place the call';
					setError(message);
					throw err;
				}

				stopRingback();
				updateOutboundStarting({
					...starting,
					reconciling: true
				});
				setError('The start response was interrupted. Confirming call status…');
				try {
					await reconcileAuthoritativeOutbound(attemptId);
				} catch {
					setError(
						'Call status is temporarily unknown. Use Cancel while the dialer keeps checking.'
					);
					return;
				}
				if (!outboundStartingRef.current && !pendingOutboundRef.current) {
					const message =
						err instanceof Error ? err.message : 'Could not place the call';
					setError(message);
					throw err;
				}
				setError(null);
			}
		},
		[
			addParticipant,
			armAudio,
			clearOutboundAttempt,
			ensureRingback,
			outboundLifecycleEnabled,
			reconcileAuthoritativeOutbound,
			stopRingback,
			updateOutboundStarting,
			updatePendingOutbound
		]
	);

	const cancelPendingOutbound = useCallback(async (): Promise<void> => {
		const pending = pendingOutboundRef.current;
		const starting = outboundStartingRef.current;
		if ((!pending && !starting) || pending?.canceling || starting?.canceling)
			return;

		if (pending) {
			updatePendingOutbound({
				...pending,
				canceling: true,
				reconciling: true
			});
		} else if (starting) {
			updateOutboundStarting({
				...starting,
				canceling: true,
				reconciling: true
			});
		}
		stopRingback();
		setError(null);
		const attemptId = pending?.attemptId ?? starting?.attemptId ?? null;
		try {
			const res = await cancelOutboundCall({
				callSid: pending?.callSid,
				attemptId
			});
			if (res.statusCode !== 'SP100') {
				throw new Error(res.statusMessage || 'Could not cancel the call');
			}
			clearOutboundAttempt();
		} catch (err) {
			// A failed/lost cancel response is ambiguous. Never manufacture fresh audio
			// from the catch path; provider-backed status decides whether it is ringing.
			if (pendingOutboundRef.current) {
				updatePendingOutbound({
					...pendingOutboundRef.current,
					canceling: false,
					reconciling: true
				});
			}
			if (outboundStartingRef.current) {
				updateOutboundStarting({
					...outboundStartingRef.current,
					canceling: false,
					reconciling: true
				});
			}
			if (!pendingOutboundRef.current && !outboundStartingRef.current) {
				setError('The customer connected before cancellation completed.');
				return;
			}
			try {
				await reconcileAuthoritativeOutbound(attemptId);
			} catch {
				const message =
					err instanceof Error ? err.message : 'Could not cancel the call';
				setError(`${message}. Call status is still being confirmed.`);
				throw err;
			}
			if (pendingOutboundRef.current || outboundStartingRef.current) {
				const message =
					err instanceof Error ? err.message : 'Could not cancel the call';
				setError(`${message}. The call is still active.`);
				throw err;
			}
		}
	}, [
		clearOutboundAttempt,
		reconcileAuthoritativeOutbound,
		stopRingback,
		updateOutboundStarting,
		updatePendingOutbound
	]);
	// Keep refs and React state aligned when provisioning/device enablement changes.
	// The durable sessionStorage attempt is intentionally retained so re-enable can
	// recover it from the backend instead of presenting a false idle state.
	useEffect(() => {
		if (enabled) return;
		stopRingback();
		outboundStartingRef.current = null;
		pendingOutboundRef.current = null;
		setOutboundStarting(null);
		setPendingOutbound(null);
		setActiveCall(null);
		setTwilioRttMs(null);
		setApiPingMs(null);
		setDeviceStatus('offline');
	}, [enabled, stopRingback]);

	// Recover after reload and keep every starting/ringing attempt bounded by an
	// authoritative provider-backed watchdog. sessionStorage is per-tab, so another
	// tab registered under the same Twilio identity does not become an owner. The
	// watchdog schedules its next pass only after the current pass finishes, so status
	// requests cannot overlap and return out of order.
	useEffect(() => {
		if (!enabled || !outboundLifecycleEnabled) return;
		let cancelled = false;
		let timer: number | null = null;
		const stored = readStoredOutboundAttempt();
		if (
			stored &&
			!outboundStartingRef.current &&
			!pendingOutboundRef.current &&
			!callRef.current
		) {
			updateOutboundStarting({...stored, reconciling: true});
		}

		const reconcile = async () => {
			if (cancelled) return;
			if (callRef.current) {
				scheduleNext();
				return;
			}
			const starting = outboundStartingRef.current;
			const pending = pendingOutboundRef.current;
			const attemptId = pending?.attemptId ?? starting?.attemptId;
			if (!attemptId) {
				scheduleNext();
				return;
			}
			try {
				await reconcileAuthoritativeOutbound(attemptId);
			} catch {
				if (cancelled) return;
				const currentPending = pendingOutboundRef.current;
				const currentStarting = outboundStartingRef.current;
				if (currentPending) {
					updatePendingOutbound({...currentPending, reconciling: true});
				}
				if (currentStarting) {
					updateOutboundStarting({...currentStarting, reconciling: true});
				}
				const startedAt =
					currentPending?.startedAt ?? currentStarting?.startedAt;
				if (startedAt && Date.now() - startedAt >= OUTBOUND_RINGBACK_MAX_MS) {
					stopRingback();
					setError(
						'Call status cannot be confirmed. Ringback is muted; Cancel remains available.'
					);
				}
			} finally {
				scheduleNext();
			}
		};

		function scheduleNext() {
			if (cancelled) return;
			timer = window.setTimeout(() => void reconcile(), OUTBOUND_WATCHDOG_MS);
		}

		void reconcile();
		return () => {
			cancelled = true;
			// A response may still arrive after logout, capability disablement, or
			// unmount. Make it stale before it can write outbound state back.
			outboundReconcileSequenceRef.current += 1;
			if (timer !== null) window.clearTimeout(timer);
		};
	}, [
		enabled,
		outboundLifecycleEnabled,
		reconcileAuthoritativeOutbound,
		stopRingback,
		updateOutboundStarting,
		updatePendingOutbound
	]);

	useEffect(() => {
		if (!enabled) return;

		let cancelled = false;
		let transport: VoiceTransport | null = null;
		let apiPingTimer: number | null = null;
		let apiPingController: AbortController | null = null;
		/** What the live transport was built from — the wizard's input on a re-test. */
		let activeVoice: {
			provider: VoiceProvider;
			providerLocked: boolean;
			token: string;
		} | null = null;
		let networkChangeBusy = false;

		/**
		 * A network change is the one event that means "this agent may be broken RIGHT
		 * NOW", so it re-tests. Reentrancy is guarded because `online` and `connection
		 * change` routinely fire together on the same physical event, and two overlapping
		 * probes would race to flip the same agent.
		 */
		const onNetworkChange = (): void => {
			if (cancelled || !activeVoice || networkChangeBusy) return;
			networkChangeBusy = true;
			void (async () => {
				try {
					// MINT A FRESH TOKEN TO PROBE WITH — never reuse the boot token.
					//
					// ⚠️ A dialer tab routinely outlives its token. Telnyx tokens last 24h,
					// the transport quietly renews its OWN copy, and the boot value captured
					// here is never updated — so in any tab older than a day this probe would
					// register with an expired JWT, fail the `registration` stage, fail it
					// again on the retry (same token), and demote a perfectly healthy agent
					// onto the fallback network. Waking a laptop fires `online`, so the
					// population is "anyone who did not reload since yesterday". It also
					// poisons the rollout numbers, recording a provisioning-shaped failure
					// for a network that is fine. One round trip on a rare path avoids all
					// of it — and picks up an admin pin applied since boot for free.
					const regionBefore = readWizardMarker().region ?? null;
					const fresh = await fetchToken();
					if (cancelled) return;
					const outcome = await runWizard(fresh, 'network-change');
					// A NEW PIN NEEDS A REBUILD JUST AS MUCH AS A FLIP DOES. The live
					// transport was built for the old region; discovering on this network
					// that the agent now needs a pinned edge changes nothing until the
					// client is reconstructed against it, and without this they would sit
					// on the failing host until their next reload.
					const changed =
						outcome.flippedTo !== null || outcome.region !== regionBefore;
					// Bumping the epoch re-runs this whole effect: teardown, fresh token,
					// new transport. The session marker written by the flip makes the boot
					// wizard skip on that re-run, and a re-run re-reads the same pin it just
					// wrote rather than rediscovering one, so this cannot loop.
					if (!cancelled && changed) setVoiceEpoch((epoch) => epoch + 1);
				} catch {
					// A token we could not mint says nothing about the agent's network.
					// Leave them exactly where they are.
				} finally {
					networkChangeBusy = false;
				}
			})();
		};

		/**
		 * Mint a token AND learn which carrier it is for. The provider comes from the
		 * backend (`dialer_agents.voice_provider`) — the browser never chooses — which
		 * is what makes flipping an agent a server-side config change.
		 */
		const fetchToken = async (): Promise<{
			token: string;
			provider: VoiceProvider;
			providerLocked: boolean;
		}> => {
			const res = await getVoiceToken();
			if (res.statusCode !== 'SP100' || !res.token) {
				throw new Error(res.statusMessage || 'Failed to get voice token');
			}
			// Default to twilio when the field is absent: an agent who has never been
			// flipped is on Twilio, so this fails safe rather than failing closed.
			return {
				token: res.token,
				provider: res.provider ?? 'twilio',
				// Absent ⇒ unpinned. An older backend that does not send this must not
				// silently freeze every agent's network.
				providerLocked: res.provider_locked === true
			};
		};

		/**
		 * The wizard's IO, in one place so both entry points (boot and network change) run
		 * the identical machine. Every call here is best-effort by contract: none of it may
		 * take out the dialer boot it sits in front of.
		 */
		const wizardIo = {
			getProbeToken: async (): Promise<string | null> => {
				const res = await getVoiceProbeToken();
				// A refusal is the ORDINARY answer — it means "not a promotion candidate"
				// (already on Primary, administrator-pinned, or never provisioned on
				// Primary) and is never surfaced to the agent.
				return res.statusCode === 'SP100' && res.token ? res.token : null;
			},
			runProbe: (token: string, region?: string) =>
				runNetworkProbe(token, {}, region),
			postFallback: async (
				provider: VoiceProvider,
				diagnostics: Record<string, unknown>
			): Promise<boolean> => {
				const res = await postVoiceFallback(provider, diagnostics);
				return res.ok === true;
			},
			recordTest: async (payload: {
				passed: boolean;
				direction: 'stay' | 'promote' | 'demote';
				failedStage?: string | null;
				detail?: Record<string, unknown>;
			}): Promise<void> => {
				await recordNetworkTest({
					passed: payload.passed,
					direction: payload.direction,
					failed_stage: payload.failedStage ?? null,
					detail: payload.detail
				}).catch(() => undefined);
			}
		};

		/**
		 * Decide which network this agent should be on, and move them if needed.
		 *
		 * Returns the carrier they were moved to (or null), AND the signaling region the
		 * transport must be built with. Both matter: `flippedTo` says the token we hold is
		 * for the wrong carrier, `region` says which Telnyx edge actually works from this
		 * machine — and a caller that drops the second one rebuilds the softphone on the
		 * host the wizard just proved unusable.
		 *
		 * At boot this runs BEFORE the transport is built, so the softphone is never live
		 * on a carrier we are about to move them off — and there is exactly one transport
		 * build in the common case.
		 */
		const runWizard = async (
			current: {provider: VoiceProvider; providerLocked: boolean; token: string},
			trigger: 'boot' | 'network-change'
		): Promise<{flippedTo: VoiceProvider | null; region: string | null}> => {
			const marker = readWizardMarker();
			setNetworkChecking(true);
			try {
				const outcome = await runNetworkWizard(
					{
						provider: current.provider,
						providerLocked: current.providerLocked,
						trigger,
						hasActiveCall: callRef.current !== null,
						demotedThisSession: marker.demoted === true,
						promotedThisSession: marker.promoted === true,
						pinnedRegion: marker.region ?? null
					},
					current.token,
					wizardIo
				);
				return {flippedTo: outcome.flippedTo, region: outcome.region};
			} finally {
				if (!cancelled) setNetworkChecking(false);
			}
		};

		/** Time a cache-bypassed request to EmberQA without backend auth or DB work. */
		const probeApi = async () => {
			if (cancelled || callRef.current) return;
			const controller = new AbortController();
			apiPingController?.abort();
			apiPingController = controller;
			const timeout = window.setTimeout(
				() => controller.abort(),
				API_PING_TIMEOUT_MS
			);
			const startedAt = performance.now();

			try {
				await fetch(`https://api.emberqa.com/?dialer-ping=${Date.now()}`, {
					method: 'HEAD',
					cache: 'no-store',
					signal: controller.signal
				});
				if (!cancelled) {
					setApiPingMs(Math.max(0, Math.round(performance.now() - startedAt)));
				}
			} catch {
				if (!cancelled && apiPingController === controller) {
					setApiPingMs(null);
				}
			} finally {
				window.clearTimeout(timeout);
				if (apiPingController === controller) {
					apiPingController = null;
				}
			}
		};

		/** Wire the per-call listeners + auto-answer. */
		const onIncoming = (call: IncomingLeg) => {
			// Pre-answer visibility into what the INVITE carried (ENG-213 direct-SIP
			// verification). `params` is the normalized allowlist output, so secrets on
			// unmapped headers (e.g. Retreaver's API key) can never appear here.
			const inviteCampaignId = call.params.campaign_id?.trim() || null;
			const inviteRetreaverUuid = call.params.retreaver_uuid?.trim() || null;
			console.info('[dialer][sip] extracted headers', {
				legId: call.legId || null,
				parentCallSid: call.params.parent_call_sid?.trim() || null,
				campaignIdFromInvite: inviteCampaignId,
				retreaverUuid: inviteRetreaverUuid,
				params: call.params
			});
			const outboundParams = readOutboundCallParameters(call.params);
			const isPendingOutbound = matchesPendingOutbound(
				pendingOutboundRef.current,
				outboundParams
			);
			const mayMatchStartingOutbound = matchesStartingOutbound(
				outboundStartingRef.current,
				outboundParams
			);

			// An explicitly outbound child leg belongs only to the tab holding the exact
			// parent SID/attempt. Ignore other-tab copies locally: reject() would send a
			// provider hangup and terminate the real owner's call.
			if (
				shouldIgnoreExplicitOutbound(
					pendingOutboundRef.current,
					outboundStartingRef.current,
					outboundParams
				)
			) {
				try {
					call.ignore();
				} catch {
					/* the parent may already be terminal */
				}
				return;
			}

			const ownership = claimIncomingOwner(callRef.current, call);
			if (!ownership.accepted) {
				// Defense in depth: the server should already have rejected this parent
				// leg, but never let a second SDK event replace ownership of the live call.
				try {
					if (outboundParams.isExplicitOutbound) call.ignore();
					else call.reject();
				} catch {
					/* a canceled leg may already be terminal */
				}
				return;
			}
			callRef.current = ownership.owner;
			const ownsOutboundInvite = isPendingOutbound || mayMatchStartingOutbound;
			let acceptedDirection: ActiveCall['direction'] | null = null;
			let terminalHandled = false;

			// ENG-211: a Retreaver buyer pointed straight at our SIP URI reaches us with
			// NO backend TeXML leg, so the browser reports the lifecycle itself. The
			// absence of a parent SID IS the direct-SIP signature — a TeXML-bridged leg
			// always carries X-Parent-Call-Sid, and firing these events for one would
			// materialize a second dialer_calls row divorced from its recording.
			const isDirectSipInbound =
				!outboundParams.isExplicitOutbound &&
				!call.params.parent_call_sid &&
				!!call.legId;
			if (isDirectSipInbound) {
				const legId = call.legId as string;
				void postInboundCallStart({
					client_call_sid: legId,
					retreaver_call_uuid: inviteRetreaverUuid,
					caller_phone: call.from || null
				})
					.then((res) => {
						console.info('[dialer][campaign] inboundStart response', {
							legId,
							statusCode: res.statusCode,
							statusMessage: res.statusMessage,
							campaignId: res.campaign_id ?? null
						});
						if (cancelled || terminalHandled || res.statusCode !== 'SP100') return;
						// The direct INVITE has no X-Campaign-Id header; the server-resolved
						// attribution fills the banner/lead form. Buffer first: against a
						// fast backend this response beats the carrier-answer accept event,
						// and the merge below only lands once activeCall exists for this leg.
						inboundCampaignByLegRef.current.set(legId, res.campaign_id ?? null);
						setActiveCall((current) =>
							current && current.clientCallSid === legId && !current.campaignId
								? {...current, campaignId: res.campaign_id ?? null, campaignPending: false}
								: current
						);
					})
					.catch(() => {
						console.warn('[dialer][campaign] inboundStart request failed', {
							legId
						});
					});
			}
			// Ended is the one event with a durable consumer on the other side (presence
			// release + ended_at). One delayed retry; total loss is backstopped by the
			// Retreaver end-of-call webhook stamping ended_at server-side.
			const reportInboundEnded = (event: CallTerminalEvent | 'error', error?: unknown) => {
				if (!isDirectSipInbound) return;
				const legId = call.legId as string;
				console.info('[dialer][sip] ended', {legId, event});
				let callDiagnostics;
				try { callDiagnostics = call.endDiagnostics?.(); } catch { /* Diagnostics must never interrupt cleanup. */ }
				const diagnostics = {
					...callDiagnostics, event, answered: acceptedDirection !== null,
					error_name: error instanceof Error ? error.name : undefined,
					error_message: error instanceof Error ? error.message : (error as {message?: string} | undefined)?.message
				};
				void postInboundCallEnded(legId, diagnostics).catch(() => {
					window.setTimeout(() => {
						void postInboundCallEnded(legId, diagnostics).catch(() => undefined);
					}, 2000);
				});
			};

			call.on('accept', () => {
				if (cancelled) return;
				// Exact backend-supplied parent SID + direction identifies the outbound
				// customer bridge without timing heuristics.
				const pending = pendingOutboundRef.current;
				const starting = outboundStartingRef.current;
				const matchesPending = matchesPendingOutbound(pending, outboundParams);
				const isOutbound = ownsOutboundInvite || matchesPending;
				const callbackContact = matchesPending
					? pending?.callbackContact
					: matchesStartingOutbound(starting, outboundParams)
						? starting?.callbackContact
						: undefined;
				acceptedDirection = isOutbound ? 'outbound' : 'inbound';
				if (isOutbound) {
					clearOutboundAttempt();
				} else if (pending || starting) {
					// Backend ownership prevents a genuine inbound/outbound overlap. If a
					// stale local attempt survived long enough to accept an inbound call,
					// the accepted live call wins and all local ringback/busy state is reset.
					clearOutboundAttempt();
				}
				// `legId` is the browser leg. The bridge markup passes the parent SID so a
				// lead save associates with the durable dialer_calls record created for
				// this call instead of materializing a second row — on both carriers,
				// where it arrives as <Parameter> and as X-Parent-Call-Sid respectively.
				const parentCallSid = call.params.parent_call_sid;
				const bufferedCampaignId =
					inboundCampaignByLegRef.current.get(call.legId || '') || null;
				const acceptedCampaignId = isOutbound
					? null
					: inviteCampaignId || bufferedCampaignId;
				const campaignSource = inviteCampaignId
					? 'invite'
					: bufferedCampaignId
						? 'inboundStart'
						: 'none';
				if (!isOutbound) {
					console.info('[dialer][campaign] accepted', {
						legId: call.legId || null,
						campaignIdFromInvite: inviteCampaignId,
						campaignIdFromInboundStart: bufferedCampaignId,
						finalCampaignId: acceptedCampaignId,
						source: campaignSource
					});
				}
				const timing = {
					startedAt: Date.now(),
					direction: acceptedDirection
				};
				connectedCallTimingRef.current.set(call, timing);
				setActiveCall({
					from: isOutbound
						? outboundParams.dialedNumber ||
							pending?.toNumber ||
							starting?.toNumber ||
							'Unknown'
						: call.from || 'Unknown',
					callSid:
						outboundParams.parentCallSid ||
						parentCallSid ||
						call.legId ||
						'',
					clientCallSid: call.legId || '',
					campaignId: acceptedCampaignId,
					campaignPending: !isOutbound && isDirectSipInbound && !acceptedCampaignId &&
						!inboundCampaignByLegRef.current.has(call.legId || ''),
					callbackContact,
					retreaverUuid: isOutbound
						? null
						: inviteRetreaverUuid,
					muted: false,
					held: false,
					holdPending: false,
					...timing
				});
				// Best-effort: tell the backend we're busy and no longer ready.
				// on_call blocks routing immediately; paused keeps the agent unavailable
				// after wrap-up until they explicitly go ready again.
				// The carrier SESSION id is what a supervisor's Listen/Whisper is matched
				// against (plans/dialer_supervision); Twilio legs report nothing extra.
				void setOnCall(true, call.carrierIds?.() ?? null).catch(() => undefined);
				void setPresence({status: 'paused'}).catch(() => undefined);
				if (isDirectSipInbound && !isOutbound) {
					// Stamps answered_at AND binds the presence slot to this exact leg —
					// the bind is what keeps the terminal release / crash self-heal working
					// regardless of how this races the setOnCall above.
					void postInboundCallAnswered(call.legId as string).catch(
						() => undefined
					);
				}
				if (!isOutbound) {
					// The carrier is already accepted and streaming both ways. This only
					// overlays a local tone on the agent's selected output device.
					answerToneRef.current?.play();
				}
			});

			// Live round-trip time to the carrier — the closest possible browser-side
			// ping to the actual media path. Twilio pushes a sample every second; the
			// Telnyx transport polls its peer connection at the same cadence.
			call.onRtt((ms) => {
				if (cancelled || callRef.current !== call) return;
				setTwilioRttMs(ms);
			});

			const clearCall = () => {
				if (cancelled) return;
				inboundCampaignByLegRef.current.delete(call.legId || '');
				answerToneRef.current?.stopTone();
				void clearHoldAudio();
				// Late terminal events from an older leg must not erase the newer call.
				callRef.current = clearCallOwner(callRef.current, call);
				if (locallyEndedCallRef.current === call) {
					locallyEndedCallRef.current = null;
				}
				if (!callRef.current) setTwilioRttMs(null);
				setActiveCall((current) => clearActiveCallOwner(current, call.legId || ''));
				if (outboundParams.isExplicitOutbound && ownsOutboundInvite) {
					const attemptId =
						outboundParams.attemptId ||
						pendingOutboundRef.current?.attemptId ||
						outboundStartingRef.current?.attemptId;
					void reconcileAuthoritativeOutbound(attemptId).catch(() => undefined);
				}
			};

			const finishCall = (event: CallTerminalEvent) => {
				if (terminalHandled) return;
				terminalHandled = true;
				reportInboundEnded(event);
				const locallyEnded = locallyEndedCallRef.current === call;
				const direction =
					acceptedDirection ??
					(ownsOutboundInvite || outboundParams.isExplicitOutbound
						? 'outbound'
						: 'inbound');
				const message = callerHangupMessage({
					event,
					direction,
					locallyEnded
				});
				if (message) showCallerHangupNotice(message);
				clearCall();
				// `disconnect` means the leg reached active media. Pre-connect cancel/reject
				// stays silent, matching the old Twilio SDK sound behavior.
				if (event === 'disconnect') answerToneRef.current?.playDisconnect();
			};
			call.on('disconnect', () => finishCall('disconnect'));
			call.on('cancel', () => finishCall('cancel'));
			call.on('reject', () => finishCall('reject'));
			call.on('error', (e?: unknown) => {
				if (cancelled || terminalHandled) return;
				terminalHandled = true;
				reportInboundEnded('error', e);
				setError((e as {message?: string} | undefined)?.message || 'Call error');
				clearCall();
			});

			// Accept every owned leg immediately. Inbound notification is a separate,
			// one-second local tone started by the accept event, so neither direction
			// of carrier audio waits for the notification to finish.
			call.accept();
		};

		const setup = async () => {
			try {
				// Request mic up front — the SDK needs it to answer. This may
				// resolve without a user gesture if permission was already granted;
				// if the browser blocks it until a gesture, armAudio() (fired from
				// the "Go ready" click) requests it again and surfaces any denial.
				const selectedInputDeviceId = inputDeviceIdRef.current;
				try {
					const stream = await navigator.mediaDevices.getUserMedia({
						audio:
							selectedInputDeviceId === 'default'
								? true
								: {deviceId: {exact: selectedInputDeviceId}}
					});
					stream.getTracks().forEach((t) => t.stop());
				} catch (e) {
					if (cancelled) return;
					setError(micErrorMessage(e));
					// Keep going: register the device anyway so it can receive
					// calls, and let armAudio() re-request the mic on the gesture.
				}
				if (cancelled) return;

				const first = await fetchToken();
				if (cancelled) return;

				// THE WIZARD RUNS BEFORE THE TRANSPORT (Subplan 07). Testing after the
				// softphone is live would leave an agent registered on — and taking calls
				// through — a network we are in the middle of condemning, and a reloading
				// agent whose presence is still 'ready' from their last session would hit
				// exactly that window. A flip means the token we already hold is for the
				// wrong carrier, so re-mint; otherwise reuse the one we have.
				const wizard = await runWizard(first, 'boot');
				if (cancelled) return;
				const active = wizard.flippedTo ? await fetchToken() : first;
				if (cancelled) return;
				const {token, provider} = active;

				// The backend chose the carrier; build the matching transport. Everything
				// below this line is provider-agnostic.
				//
				// `region` is the wizard's OTHER output and is load-bearing on the Telnyx
				// side: when the default signaling host is unusable from this machine, the
				// softphone has to reach the same edge the probe passed on, or we rebuild
				// the exact outage that was just measured.
				transport =
					provider === 'telnyx'
						? new TelnyxTransport({
								refreshToken: async () => (await fetchToken()).token,
								onError: (message) => !cancelled && setError(message),
								onMicrophoneUnavailable: reason => !cancelled && reportMicrophoneProblem(reason),
								onSpeakerAvailabilityChange: available => !cancelled && reportSpeakerAvailability(available),
								region: wizard.region ?? undefined,
								inputDeviceId: inputDeviceIdRef.current,
								outputDeviceId: outputDeviceIdRef.current
							})
						: new TwilioTransport({
								refreshToken: async () => (await fetchToken()).token,
								onError: (message) => !cancelled && setError(message),
								onMicrophoneUnavailable: reason => !cancelled && reportMicrophoneProblem(reason)
							});
				transportRef.current = transport;

				// ⚠️ Posted to the backend as `twilio_device_status` on every heartbeat.
				// The name is legacy; the GATE is carrier-neutral. If a transport stops
				// reporting 'registered', claimInboundCallByAgent stops claiming and every
				// inbound call for this agent is rejected agent_busy_or_unreachable.
				transport.onStatus((status, statusError) => {
					if (cancelled) return;
					setDeviceStatus(status);
					if (statusError) setError(statusError);
				});
				transport.onIncoming(onIncoming);
				transport.onParticipantChange?.(onParticipantChange);
				transport.onSupervisionChange?.(onSupervisionChange);

				// Twilio reports the device selection the SDK actually settled on; Telnyx
				// has no equivalent event, and there its selection is only ever ours. This
				// must be registered before the SDK Device registers: Bluetooth hardware can
				// finish selecting its input/output during that registration window.
				if (transport instanceof TwilioTransport) {
					transport.onDeviceChange((input, output) => {
						if (cancelled) return;
						inputDeviceIdRef.current = input;
						setInputDeviceId(input);
						outputDeviceIdRef.current = output;
						setOutputDeviceId(output);
					});
				}

				await transport.register(token);
				if (cancelled) return;
				if (provider === 'twilio') reportSpeakerAvailability(true);
				// A reloaded supervisor has lost the audio leg: close any session the
				// backend still holds open so the reservation is released.
				if (transportRef.current?.expectSupervision) {
					void getCurrentSupervision()
						.then((res) => {
							if (!cancelled && res.session) void stopSupervisionApi(res.session.id).catch(() => undefined);
						})
						.catch(() => undefined);
				}
				void probeApi();
				apiPingTimer = window.setInterval(
					() => void probeApi(),
					API_PING_INTERVAL_MS
				);

				// Re-test when the machine's network actually changes. DEMOTION ONLY — the
				// wizard's own entry gate enforces that, and the reason is that a flapping
				// wifi would otherwise swing an agent back and forth, each swing costing a
				// Retreaver re-point and a window where our database and Retreaver disagree
				// about which number to dial.
				activeVoice = active;
				builtVoiceProviderRef.current = provider;
				setVoiceProvider(provider);
				window.addEventListener('online', onNetworkChange);
				networkInfo()?.addEventListener('change', onNetworkChange);
			} catch (e) {
				if (cancelled) return;
				setDeviceStatus('error');
				setError(e instanceof Error ? e.message : 'Failed to start softphone');
			}
		};

		void setup();

		return () => {
			cancelled = true;
			window.removeEventListener('online', onNetworkChange);
			networkInfo()?.removeEventListener('change', onNetworkChange);
			activeVoice = null;
			builtVoiceProviderRef.current = null;
			if (apiPingTimer !== null) {
				window.clearInterval(apiPingTimer);
			}
			apiPingController?.abort();
			try {
				callRef.current?.disconnect();
			} catch {
				/* ignore */
			}
			void clearHoldAudio();
			try {
				transport?.destroy();
			} catch {
				/* ignore */
			}
			transportRef.current = null;
			setVoiceProvider(null);
			callRef.current = null;
			ringbackRef.current?.stop();
			ringbackRef.current = null;
			answerToneRef.current?.dispose();
			answerToneRef.current = null;
			dismissCallerHangupNotice();
		};
	}, [
		onParticipantChange,
		onSupervisionChange,
		clearOutboundAttempt,
		clearHoldAudio,
		dismissCallerHangupNotice,
		enabled,
		reconcileAuthoritativeOutbound,
		showCallerHangupNotice,
		updatePendingOutbound,
		// A mid-session flip (Subplan 07) rebuilds the transport through this effect's own
		// teardown rather than through a second, drift-prone one of its own.
		voiceEpoch,
		reportSpeakerAvailability
	]);

	return {
		microphoneBlocked,
		speakerBlocked,
		participant,
		participantNotice,
		canAddParticipant: participantEnabled && !!transportRef.current?.startParticipant && !!activeCall &&
			!participant && !activeCall.held && !activeCall.holdPending && !activeCall.muted,
		mergeParticipant,
		endParticipant,
		supervision,
		supervisionNotice,
		canSupervise: !!transportRef.current?.expectSupervision && deviceStatus === 'registered' &&
			!activeCall && !participant && !outboundStarting && !pendingOutbound && !supervision,
		startSupervising,
		stopSupervising,
		switchSupervisionRole,
		deviceStatus,
		activeCall,
		twilioRttMs,
		apiPingMs,
		error,
		networkChecking,
		callerHangupNotice,
		dismissCallerHangupNotice,
		outboundStarting,
		pendingOutbound,
		inputDeviceId,
		outputDeviceId,
		mute,
		setHold,
		hangup,
		armAudio,
		startOutbound,
		cancelPendingOutbound,
		setInputDevice,
		setOutputDevice,
		reportServerProvider,
		voiceProvider,
		liveEchoAvailable: voiceProvider === 'telnyx' && deviceStatus === 'registered' &&
			!!transportRef.current?.expectEchoTest &&
			!activeCall && !participant && !outboundStarting && !pendingOutbound && !supervision,
		startLiveEchoTest,
		cancelLiveEchoTest
	};
}

const OUTBOUND_WATCHDOG_MS = 5_000;
const OUTBOUND_RINGBACK_MAX_MS = 60_000;
const OUTBOUND_ATTEMPT_STORAGE_KEY = 'pp_dialer_outbound_attempt';

const API_PING_INTERVAL_MS = 15_000;
const API_PING_TIMEOUT_MS = 5_000;
const CALLER_HANGUP_NOTICE_MS = 6_000;

/**
 * `navigator.connection` is still unshipped on Safari and absent from the DOM lib types,
 * so it is read defensively rather than declared — the `online` listener alone is a
 * perfectly good trigger on browsers that lack it.
 */
const networkInfo = (): EventTarget | null => {
	if (typeof navigator === 'undefined') return null;
	const connection = (navigator as Navigator & {connection?: EventTarget})
		.connection;
	return connection && typeof connection.addEventListener === 'function'
		? connection
		: null;
};

class AmbiguousOutboundStartError extends Error {}
class DefinitiveOutboundStartError extends Error {}

function newOutboundAttemptId(): string {
	if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
	return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`;
}

function storeOutboundAttempt(attempt: StartingOutboundCall): void {
	// Keep CRM names and imported form answers in memory for this tab's call.
	const {callbackContact: _callbackContact, ...recoverableAttempt} = attempt;
	try {
		sessionStorage.setItem(
			OUTBOUND_ATTEMPT_STORAGE_KEY,
			JSON.stringify(recoverableAttempt)
		);
	} catch {
		/* recovery remains available for the current mount */
	}
}

function readStoredOutboundAttempt(): StartingOutboundCall | null {
	try {
		const raw = sessionStorage.getItem(OUTBOUND_ATTEMPT_STORAGE_KEY);
		if (!raw) return null;
		const value = JSON.parse(raw) as Partial<StartingOutboundCall>;
		if (
			typeof value.attemptId !== 'string' ||
			typeof value.toNumber !== 'string' ||
			typeof value.startedAt !== 'number'
		) {
			clearStoredOutboundAttempt();
			return null;
		}
		return {
			attemptId: value.attemptId,
			toNumber: value.toNumber,
			startedAt: value.startedAt,
			canceling: false,
			reconciling: true,
			outboundLeadId:
				typeof value.outboundLeadId === 'string' ? value.outboundLeadId : null,
			directLeadId:
				typeof value.directLeadId === 'string' ? value.directLeadId : null
		};
	} catch {
		clearStoredOutboundAttempt();
		return null;
	}
}

function clearStoredOutboundAttempt(): void {
	try {
		sessionStorage.removeItem(OUTBOUND_ATTEMPT_STORAGE_KEY);
	} catch {
		/* no-op */
	}
}

/** Turn a getUserMedia rejection into a user-facing message. */
function micErrorMessage(e: unknown): string {
	const name = (e as {name?: string} | null)?.name;
	switch (name) {
		case 'NotAllowedError':
		case 'SecurityError':
			return 'Microphone access was blocked. Allow the mic in your browser to take calls.';
		case 'NotFoundError':
		case 'DevicesNotFoundError':
			return 'No microphone found. Connect a mic to take calls.';
		case 'NotReadableError':
			return 'Your microphone is in use by another app. Close it and try again.';
		default:
			return (
				(e as {message?: string} | null)?.message ||
				'Could not access your microphone.'
			);
	}
}
