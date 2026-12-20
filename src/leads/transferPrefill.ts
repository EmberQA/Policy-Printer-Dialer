import type {FormField, TransferPrefill} from '@/lib/api';
import {stateFormValueFromCode} from '@/lib/phone';
import type {LeadFormData} from './FormRenderer';

/** Only published, editable transfer fields. State may already hold an inferred
 * area-code fallback. A deliberate edit (including clearing it) always wins. */
export function mergeTransferPrefill(
	schema: FormField[],
	current: LeadFormData,
	fields: TransferPrefill,
	touched: ReadonlySet<string>
): LeadFormData {
	const next = {...current};
	for (const field of schema) {
		const {key, type} = field;
		if (field.active === false || touched.has(key)) continue;
		if (
			key === 'state' &&
			fields.state &&
			['text', 'select', 'radio'].includes(type)
		) {
			const state = stateFormValueFromCode(fields.state, field.options);
			if (state) next.state = state;
			continue;
		}
		if (current[key] != null && current[key] !== '') continue;
		if (key === 'age' && type === 'number' && fields.age !== undefined) {
			next.age = fields.age;
		} else if (
			(key === 'first_name' ||
				key === 'last_name' ||
				key === 'address' ||
				key === 'zip') &&
			(type === 'text' || type === 'textarea') &&
			fields[key]
		) {
			next[key] = fields[key];
		}
	}
	return next;
}
