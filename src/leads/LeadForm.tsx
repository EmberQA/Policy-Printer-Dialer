/**
 * LeadForm — the lead-capture card shown during/after an active call (Subplan 04).
 *
 * Fetches the campaign's published form + dispositions (leadForm/get), pre-fills
 * the caller's phone, lets the agent fill the schema-driven fields + pick a
 * disposition, and saves the lead (lead/save) tied to the call's CallSid. The
 * backend validates server-side; we surface its first error inline.
 *
 * Pending transfer details get a short, bounded retry after the initial load.
 * The parent keys by callSid so every new call starts with a fresh form.
 */

import {useEffect, useMemo, useRef, useState} from 'react';
import {
	AlertTriangle,
	Ban,
	Calculator,
	CheckCircle2,
	ExternalLink,
	Loader2,
	RotateCcw,
	Save
} from 'lucide-react';
import {Dialog as DialogPrimitive} from 'radix-ui';
import {Badge} from '@/components/ui/badge';
import {Card, CardContent, CardHeader} from '@/components/ui/card';
import {Button} from '@/components/ui/button';
import {Label} from '@/components/ui/label';
import {
	getLeadFormBundle,
	saveCallDisposition,
	saveLead,
	updateLead,
	type DialerDisposition,
	type DialerForm,
	type ReturningCallerLead
} from '@/lib/api';
import {stateFormValueFromCode, stateFormValueFromPhone} from '@/lib/phone';
import {buildLeadEditFormData, deriveLeadName} from '@/pages/crmLeadEdit';
import {FormRenderer, type LeadFormData} from './FormRenderer';
import {mergeTransferPrefill} from './transferPrefill';
import {DispositionSelect} from './DispositionSelect';
import {useLeadNotes} from './LeadNotesContext';
import {useLeadFormBridge} from './LeadFormBridgeContext';
import {openQuoteFromForm} from '@/quotes/quoteLink';
import {QuoteButton} from '@/quotes/QuoteButton';
import {quotePrefillFromForm} from '@/quotes/formPrefill';

export function LeadForm({
	campaignId,
	callSid,
	callerPhone,
	hidePhone = false,
	onComplete,
	showClear = true,
	editLead = null,
	prefill = null,
	publishToScriptDoc = false
}: {
	campaignId: string;
	/** Tying the lead to the call. Null for a manual lead with no live call. */
	callSid: string | null;
	callerPhone: string | null;
	hidePhone?: boolean;
	/** Called once this call has either a saved lead or confirmed no-lead outcome. */
	onComplete?: () => Promise<void> | void;
	showClear?: boolean;
	/**
	 * Edit-in-place mode for direct-dial callbacks: when set, this form is seeded from
	 * the caller's most-recent prior lead and Save UPDATES that lead (bumping its info +
	 * timestamps) instead of creating a new one. Null → normal blank New-Lead behavior.
	 */
	editLead?: ReturningCallerLead | null;
	prefill?: Pick<ReturningCallerLead, 'name' | 'form_data' | 'form_schema_snapshot'> | null;
	/**
	 * Publish this form's schema + values to the call script doc (ENG-298) so its
	 * linked blanks can show them. Only the Dial screen's live-call form sets this —
	 * a second mounted LeadForm (manual lead logging) must not take over the view.
	 */
	publishToScriptDoc?: boolean;
}) {
	const [form, setForm] = useState<DialerForm | null>(null);
	const [dispositions, setDispositions] = useState<DialerDisposition[]>([]);
	const initialAnswers = useRef<LeadFormData>({});
	const touched = useRef(new Set<string>());
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);

	const [formData, setFormData] = useState<LeadFormData>({});
	const [dispositionKey, setDispositionKey] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [completingWithoutLead, setCompletingWithoutLead] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [savedLeadId, setSavedLeadId] = useState<string | null>(null);
	const [pendingDispositionAction, setPendingDispositionAction] = useState<
		'save' | 'skip' | null
	>(null);
	const busy = saving || completingWithoutLead;
	// Quotes are keyed by the caller's number (ENG-286): the live caller ID,
	// else the phone typed on the form. Saving the lead doesn't matter — any
	// lead / CRM record with this number opens the same quote.
	// The FORM is the source of truth: the phone typed on it wins; the live
	// caller ID only fills in when the phone field is blank.
	const typedPhone = (formData as Record<string, unknown>).phone;
	const quotePhone = hidePhone
		? null
		: (typeof typedPhone === 'string' && typedPhone.trim()) || callerPhone || null;

	// The quote tab this form opened. A stable window NAME per call lets the bar
	// focus it, or reopen it (reloading the saved quote) if the agent closed it.
	const newQuoteWindowName = () =>
		`pp-quote-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Date.now()}`;
	const quoteWindowName = useRef(newQuoteWindowName());
	const quoteWindowRef = useRef<Window | null>(null);
	const [quoteOpened, setQuoteOpened] = useState(false);

	// What the open quote tab was prefilled with. If the agent has edited the
	// form since (a different number, a corrected DOB…), the next click reloads
	// the tab with the CURRENT form — otherwise it just brings the tab forward.
	const quoteOpenedWith = useRef<string | null>(null);

	const onGetQuote = () => {
		// A restricted caller can still get a scratch quote. Keep the phone
		// out of both the tab handoff and the quote session.
		const answers = hidePhone ? {...formData, phone: null} : formData;
		const signature = JSON.stringify([quotePhone, quotePrefillFromForm(answers)]);
		const win = quoteWindowRef.current;
		if (quoteOpened && win && !win.closed && quoteOpenedWith.current === signature) {
			win.focus();
			return;
		}
		quoteWindowRef.current = openQuoteFromForm(answers, quotePhone, quoteWindowName.current);
		quoteOpenedWith.current = signature;
		setQuoteOpened(true);
	};

	// A newly revealed number opens its saved quote separately, preserving
	// any unsaved work already open in the scratch tab.
	useEffect(() => {
		setQuoteOpened(false);
		quoteWindowRef.current = null;
		quoteOpenedWith.current = null;
		quoteWindowName.current = newQuoteWindowName();
	}, [callSid, editLead?.id, hidePhone]);
	const {setNote} = useLeadNotes();
	const {setView: setBridgeView} = useLeadFormBridge();

	const initialFormData = (
		nextForm: DialerForm | null,
		retreaverCallerState: string | null
	): LeadFormData => {
		const saved = prefill ?? editLead;
		const schema = nextForm?.schema ?? [];
		const initialData: LeadFormData = saved
			? buildLeadEditFormData(schema, saved.form_schema_snapshot, saved.form_data, prefill?.name)
			: {};
		const phoneField = schema.find(
			(f) => f.type === 'phone' || f.key === 'phone'
		);
		const stateField = schema.find((field) => field.key === 'state');
		// Always-on call notes (a plain `notes` key when the form has none).
		const notesKey = prefill
			? (schema.find((field) => field.key === 'notes' || field.key === 'note')?.key ?? 'notes')
			: 'notes';
		const savedNotes = saved?.form_data.notes ?? (prefill ? saved?.form_data.note : undefined);
		if (typeof savedNotes === 'string' && initialData[notesKey] === undefined) {
			initialData[notesKey] = savedNotes;
		}

		// The live caller number always wins for the current form's phone field.
		if (phoneField && callerPhone) {
			initialData[phoneField.key] = callerPhone;
		}

		// Autofill only the exact `state` key. A prior returning-caller answer wins,
		// then Retreaver's routed state, then the caller-number area code fallback.
		if (stateField && !hasFormValue(initialData[stateField.key])) {
			const callStateValue = retreaverCallerState
				? stateFormValueFromCode(retreaverCallerState, stateField.options)
				: null;
			const fallbackStateValue = callerPhone
				? stateFormValueFromPhone(callerPhone, stateField.options)
				: null;
			const stateValue = callStateValue ?? fallbackStateValue;
			if (import.meta.env.DEV) {
				console.info('[dialer][lead] state autofill', {
					source:
						callStateValue !== null
							? 'retreaver_call'
							: fallbackStateValue !== null
								? 'area_code_fallback'
								: 'unavailable',
					state: stateValue
				});
			}
			if (stateValue !== null) initialData[stateField.key] = stateValue;
		}

		return initialData;
	};

	// Best-effort name field key (so we can send a top-level name column too).
	const nameFieldKey = useMemo(() => {
		const keys = (form?.schema ?? []).map((f) => f.key);
		if (keys.includes('first_name') || keys.includes('last_name')) return null;
		return keys.find((k) => k === 'name') ?? null;
	}, [form]);
	const noteField = useMemo(
		() =>
			(form?.schema ?? []).find(
				(field) => field.key === 'notes' || field.key === 'note'
			) ?? {key: 'notes', label: 'Notes'},
		[form]
	);

	useEffect(() => {
		let cancelled = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		touched.current = new Set();
		setLoading(true);
		setLoadError(null);
		getLeadFormBundle(campaignId, callSid)
			.then((res) => {
				if (cancelled) return;
				if (res.statusCode !== 'SP100') {
					setLoadError(res.statusMessage || 'Failed to load lead form');
					return;
				}
				setForm(res.form ?? null);
				setDispositions(res.dispositions ?? []);
				// Edit-in-place seeds the prior lead's disposition; new leads start blank.
				setDispositionKey(editLead?.disposition_id ?? null);
				setSaveError(null);
				setSavedLeadId(null);
				const schema = res.form?.schema ?? [];
				const initial = initialFormData(res.form ?? null, res.caller_state ?? null);
				const canPrefill = callSid && !editLead && !prefill && res.form;
				initialAnswers.current = canPrefill && res.lead_prefill
					? mergeTransferPrefill(schema, initial, res.lead_prefill, new Set())
					: initial;
				setFormData(initialAnswers.current);

				// Both the answer event and Selected ping can race this request.
				// Retry only the pending transfer. Never reload the form or disposition.
				if (!canPrefill || !res.lead_prefill_pending) return;
				const delays = [300, 800, 1600];
				const refresh = (attempt: number) => {
					retry = setTimeout(async () => {
						if (cancelled) return;
						try {
							const updated = await getLeadFormBundle(campaignId, callSid);
							if (cancelled || updated.statusCode !== 'SP100' || updated.form?.id !== res.form?.id) return;
							const fields = updated.lead_prefill;
							if (fields) {
								const edited = new Set(touched.current);
								initialAnswers.current = mergeTransferPrefill(schema, initial, fields, new Set());
								setFormData((current) => mergeTransferPrefill(schema, current, fields, edited));
							} else if (updated.lead_prefill_pending && attempt + 1 < delays.length) {
								refresh(attempt + 1);
							}
						} catch {
							// Optional enrichment must never interrupt manual lead entry.
						}
					}, delays[attempt]);
				};
				refresh(0);
			})
			.catch((err) => {
				if (cancelled) return;
				setLoadError(readError(err, 'Failed to load lead form'));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
			clearTimeout(retry);
		};
		// Re-fetch + reset when the campaign, the call, or the edited lead changes.
	}, [campaignId, callSid, callerPhone, editLead?.id, prefill]);

	const onField = (key: string, value: unknown) => {
		touched.current.add(key);
		setFormData((prev) => ({...prev, [key]: value}));
	};

	useEffect(() => {
		if (!noteField) {
			setNote(null);
			return;
		}
		setNote({
			key: noteField.key,
			label: noteField.label,
			value:
				typeof formData[noteField.key] === 'string'
					? (formData[noteField.key] as string)
					: '',
			onChange: (value) => onField(noteField.key, value)
		});
	}, [formData, noteField, setNote]);

	useEffect(() => () => setNote(null), [setNote]);

	// ENG-298 — publish the form's schema + values to the call script doc
	// (read-only: the doc only displays them in its linked blanks).
	useEffect(() => {
		if (!publishToScriptDoc || loading) return;
		setBridgeView({schema: form?.schema ?? [], formData});
	}, [publishToScriptDoc, loading, form, formData, setBridgeView]);

	useEffect(
		() => () => {
			if (publishToScriptDoc) setBridgeView(null);
		},
		[publishToScriptDoc, setBridgeView]
	);

	const selectedDisposition = useMemo(
		() =>
			dispositions.find((d) => d.disposition_key === dispositionKey) ?? null,
		[dispositions, dispositionKey]
	);

	const requireDisposition = (): boolean => {
		if (dispositionKey) return true;
		setSaveError(
			dispositions.length === 0
				? 'A disposition is required, but none are configured for this campaign.'
				: 'Select a disposition before completing this call.'
		);
		return false;
	};

	const derivedName = (): string | null => {
		if (prefill) return deriveLeadName(form?.schema ?? [], formData, prefill.name ?? '');
		const fd = formData as Record<string, unknown>;
		if (nameFieldKey && typeof fd[nameFieldKey] === 'string') {
			return (fd[nameFieldKey] as string) || null;
		}
		const first = typeof fd.first_name === 'string' ? fd.first_name : '';
		const last = typeof fd.last_name === 'string' ? fd.last_name : '';
		const full = `${first} ${last}`.trim();
		return full || null;
	};

	const onSave = async (): Promise<boolean> => {
		setSaving(true);
		setSaveError(null);
		try {
			// Edit-in-place (callback): UPDATE the prior lead so its info + timestamps
			// refresh, rather than creating a duplicate. Otherwise create a new lead.
			const res = editLead
				? await updateLead({
						lead_id: editLead.id,
						name: derivedName(),
						disposition_id: dispositionKey,
						form_data: formData
					})
				: await saveLead({
						campaign_id: campaignId,
						twilio_call_sid: callSid,
						caller_phone: callerPhone,
						name: derivedName(),
						disposition_id: dispositionKey,
						form_data: formData
					});
			if (res.statusCode !== 'SP100') {
				setSaveError(res.statusMessage || 'Could not save lead');
				return false;
			}
			setSavedLeadId(res.lead_id ?? editLead?.id ?? null);
			await onComplete?.();
			return true;
		} catch (err) {
			setSaveError(readError(err, 'Could not save lead'));
			return false;
		} finally {
			setSaving(false);
		}
	};

	const onConfirmDispositionAction = async () => {
		if (!requireDisposition()) return;
		if (pendingDispositionAction === 'save') {
			if (await onSave()) setPendingDispositionAction(null);
			return;
		}
		if (pendingDispositionAction !== 'skip') return;
		setCompletingWithoutLead(true);
		setSaveError(null);
		const finishWrapUp = async () => {
			await onComplete?.();
			setPendingDispositionAction(null);
		};
		try {
			// A missing/unresolvable call must not trap an agent in wrap-up. There is
			// nowhere to persist a call-only disposition, so complete the UI flow.
			if (!callSid) {
				await finishWrapUp();
				return;
			}
			const res = await saveCallDisposition({
				campaign_id: campaignId,
				twilio_call_sid: callSid,
				caller_phone: callerPhone,
				disposition_id: dispositionKey!
			});
			if (res.statusCode === 'SP105') {
				await finishWrapUp();
				return;
			}
			if (res.statusCode !== 'SP100') {
				throw new Error(res.statusMessage || 'Could not save call disposition');
			}
			await finishWrapUp();
		} catch (err) {
			const message = readError(err, 'Could not complete call wrap-up');
			const statusCode = (err as any)?.response?.data?.statusCode;
			if (statusCode === 'SP105' || message === 'Call not found') {
				try {
					await finishWrapUp();
				} catch (finishErr) {
					setSaveError(readError(finishErr, 'Could not complete call wrap-up'));
				}
			} else {
				setSaveError(message);
			}
		} finally {
			setCompletingWithoutLead(false);
		}
	};

	return (
		<Card className="shadow-xs">
			{savedLeadId && (
				<CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0 px-4 pb-0 pt-3">
					<Badge className="bg-success text-success-foreground">
						<CheckCircle2 className="size-3" />
						saved
					</Badge>
				</CardHeader>
			)}
			<CardContent className="space-y-5 p-4 text-sm">
				{loading && (
					<p className="flex items-center gap-2 text-muted-foreground">
						<Loader2 className="size-4 animate-spin" />
						Loading form…
					</p>
				)}
				{loadError && <p className="text-destructive">{loadError}</p>}

				{!loading && !loadError && (
					<>
						{form ? (
							<FormRenderer
								schema={form.schema}
								hidePhone={hidePhone}
								value={formData}
								onChange={onField}
								disabled={busy}
								excludeKeys={noteField ? [noteField.key] : []}
							/>
						) : (
							<p className="text-muted-foreground">
								No lead form is published for this campaign yet — you can still
								record a disposition.
							</p>
						)}

						{quoteOpened ? (
							<button
								type="button"
								onClick={onGetQuote}
								className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-left transition-colors hover:bg-primary/10"
							>
								<span className="flex items-center gap-2.5">
									<span className="relative flex size-2">
										<span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-60" />
										<span className="relative inline-flex size-2 rounded-full bg-primary" />
									</span>
									<span className="text-sm font-medium">Quote in progress</span>
								</span>
								<span className="flex items-center gap-1 text-sm font-medium text-primary">
									Open quote
									<ExternalLink className="size-3.5" />
								</span>
							</button>
						) : (
							<QuoteButton
								type="button"
								className="h-11 w-full text-base"
								wrapperClassName="flex w-full"
								onClick={onGetQuote}
							>
								<Calculator className="size-5" />
								Get a quote
							</QuoteButton>
						)}

						{hidePhone && (
							<p className="text-xs text-muted-foreground">
								Quotes opened while the phone is hidden won’t auto-save.
							</p>
						)}
						{saveError && <p className="text-destructive">{saveError}</p>}

						<div className="flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center">
							<Button
								variant="success"
								onClick={() => setPendingDispositionAction('save')}
								disabled={busy}
							>
								{saving ? (
									<Loader2 className="size-4 animate-spin" />
								) : (
									<Save className="size-4" />
								)}
								{saving
									? 'Saving…'
									: editLead
										? savedLeadId
											? 'Update Again'
											: 'Update Lead'
										: savedLeadId
											? 'Save Again'
											: 'Save Lead'}
							</Button>
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() => setPendingDispositionAction('skip')}
							>
								<Ban className="size-4" />
								Don't Save
							</Button>
							<DialogPrimitive.Root
								open={pendingDispositionAction !== null}
								onOpenChange={(open) => {
									if (!open) setPendingDispositionAction(null);
								}}
							>
								<DialogPrimitive.Portal>
									<DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/45 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
									<DialogPrimitive.Content className="fixed left-1/2 top-1/2 z-50 grid w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-lg border bg-popover p-5 text-popover-foreground shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95">
										<div className="flex gap-3">
											{pendingDispositionAction === 'skip' && (
												<div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
													<AlertTriangle className="size-5" />
												</div>
											)}
											<div className="space-y-2">
												<DialogPrimitive.Title className="text-base font-semibold">
													{pendingDispositionAction === 'save'
														? editLead
															? 'Update lead'
															: 'Save lead'
														: 'Do Not Save Lead'}
												</DialogPrimitive.Title>
												<DialogPrimitive.Description className="text-sm leading-6 text-muted-foreground">
													{pendingDispositionAction === 'skip'
														? 'The lead will not be saved, but the selected disposition will still be recorded for this call.'
														: 'Choose a disposition before saving this lead.'}
												</DialogPrimitive.Description>
											</div>
										</div>
										<div className="space-y-2">
											<Label>Disposition</Label>
											<DispositionSelect
												dispositions={dispositions}
												value={dispositionKey}
												onChange={setDispositionKey}
												disabled={busy}
											/>
											{dispositions.length === 0 && (
												<p className="text-sm text-destructive">
													No dispositions are configured for this campaign.
												</p>
											)}
											{selectedDisposition && (
												<p className="text-xs text-muted-foreground">
													Selected: {selectedDisposition.label}
												</p>
											)}
										</div>
										<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
											<DialogPrimitive.Close asChild>
												<Button type="button" variant="outline" disabled={busy}>
													Cancel
												</Button>
											</DialogPrimitive.Close>
											<Button
												type="button"
												variant={
													pendingDispositionAction === 'skip'
														? 'destructive'
														: 'success'
												}
												disabled={busy || !dispositionKey}
												onClick={onConfirmDispositionAction}
											>
												{completingWithoutLead && (
													<Loader2 className="size-4 animate-spin" />
												)}
												{pendingDispositionAction === 'save'
													? editLead
														? 'Update lead'
														: 'Save lead'
													: 'Dont Save Lead'}
											</Button>
										</div>
									</DialogPrimitive.Content>
								</DialogPrimitive.Portal>
							</DialogPrimitive.Root>
							{showClear && (
								<Button
									type="button"
									variant="outline"
									disabled={busy}
									onClick={() => {
										setSaveError(null);
										setSavedLeadId(null);
										setDispositionKey(null);
										touched.current.clear();
										setFormData(initialAnswers.current);
									}}
								>
									<RotateCcw className="size-4" />
									Clear
								</Button>
							)}
							{savedLeadId && (
								<span className="text-xs leading-5 text-muted-foreground">
									{editLead
										? 'Lead updated.'
										: 'Lead saved. Editing and re-saving creates a new lead in V1.'}
								</span>
							)}
							{!savedLeadId && (
								<span className="text-xs leading-5 text-muted-foreground">
									{editLead
										? 'Updating this returning caller’s existing lead.'
										: 'Lead will be linked to this call automatically.'}
								</span>
							)}
						</div>
					</>
				)}
			</CardContent>
		</Card>
	);
}

function hasFormValue(value: unknown): boolean {
	return value !== undefined && value !== null && value !== '';
}

function readError(err: any, fallback: string): string {
	return err?.response?.data?.statusMessage || err?.message || fallback;
}
