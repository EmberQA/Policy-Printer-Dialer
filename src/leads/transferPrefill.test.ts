import {describe, expect, it} from 'vitest';
import type {FormField} from '@/lib/api';
import {mergeTransferPrefill} from './transferPrefill';

const schema: FormField[] = [
	'first_name',
	'last_name',
	'phone',
	'age',
	'address',
	'zip',
	'state',
	'dob'
].map((key, sort_order) => ({
	key,
	sort_order,
	label: key,
	type: key === 'age' ? 'number' : 'text'
}));
const fields = {
	first_name: 'Avery',
	last_name: 'Sample',
	age: 75,
	address: '100 Example St',
	zip: '02101',
	state: 'IL',
	phone: 'untrusted',
	dob: 'unknown'
};

describe('Transfer form autofill', () => {
	it('uses the routed state and live phone, keeps ZIP as text and leaves DOB alone', () => {
		expect(
			mergeTransferPrefill(
				schema,
				{phone: 'live', state: 'Florida (FL)'},
				fields,
				new Set()
			)
		).toEqual({
			first_name: 'Avery',
			last_name: 'Sample',
			age: 75,
			address: fields.address,
			zip: '02101',
			state: 'Illinois (IL)',
			phone: 'live'
		});
	});
	it('preserves deliberate clears, state corrections and existing answers on late delivery', () => {
		const initial = {first_name: '', last_name: 'Saved', state: 'Texas (TX)'};
		const next = mergeTransferPrefill(
			schema,
			initial,
			fields,
			new Set(['first_name', 'state', 'zip'])
		);
		expect(next).toEqual({...initial, age: 75, address: fields.address});
		expect(initial).not.toHaveProperty('age');
	});
	it('does not submit absent, inactive or incompatible fields', () => {
		const partial: FormField[] = [
			{...schema[0], active: false},
			{...schema[3], type: 'date'},
			{
				...schema[6],
				type: 'select',
				options: [{value: 'IL', label: 'Illinois'}]
			}
		];
		expect(mergeTransferPrefill(partial, {}, fields, new Set())).toEqual({
			state: 'IL'
		});
	});
});
