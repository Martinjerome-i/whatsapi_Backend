import { BadRequestException } from '@nestjs/common';
import { CrmFieldType } from '@prisma/client';

export interface BuiltInFieldSeed {
  fieldKey: string;
  label: string;
  fieldType: CrmFieldType;
  isBuiltIn: true;
  isEnabled: boolean;
  isRequired: boolean;
  displayOrder: number;
}

export const BUILT_IN_FIELD_SEEDS: BuiltInFieldSeed[] = [
  { fieldKey: 'name', label: 'Name', fieldType: 'TEXT', isBuiltIn: true, isEnabled: true, isRequired: true, displayOrder: 1 },
  { fieldKey: 'phone', label: 'Phone', fieldType: 'PHONE', isBuiltIn: true, isEnabled: true, isRequired: true, displayOrder: 2 },
  { fieldKey: 'email', label: 'Email', fieldType: 'EMAIL', isBuiltIn: true, isEnabled: true, isRequired: false, displayOrder: 3 },
  { fieldKey: 'address', label: 'Address', fieldType: 'TEXTAREA', isBuiltIn: true, isEnabled: true, isRequired: false, displayOrder: 4 },
  { fieldKey: 'city', label: 'City', fieldType: 'TEXT', isBuiltIn: true, isEnabled: false, isRequired: false, displayOrder: 5 },
  { fieldKey: 'state', label: 'State', fieldType: 'TEXT', isBuiltIn: true, isEnabled: false, isRequired: false, displayOrder: 6 },
  { fieldKey: 'country', label: 'Country', fieldType: 'TEXT', isBuiltIn: true, isEnabled: false, isRequired: false, displayOrder: 7 },
  { fieldKey: 'company', label: 'Company', fieldType: 'TEXT', isBuiltIn: true, isEnabled: true, isRequired: false, displayOrder: 8 },
  { fieldKey: 'notes', label: 'Notes', fieldType: 'TEXTAREA', isBuiltIn: true, isEnabled: true, isRequired: false, displayOrder: 9 },
];

export const BUILT_IN_FIELD_KEYS = new Set(BUILT_IN_FIELD_SEEDS.map((f) => f.fieldKey));

/**
 * Normalize phone numbers to consistent E.164 international format (+<7..15 digits>).
 */
export function normalizePhoneNumber(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    throw new BadRequestException('Phone number is required');
  }
  let cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  } else if (!cleaned.startsWith('+')) {
    cleaned = `+${cleaned}`;
  }
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
    throw new BadRequestException(
      'Phone number must be a valid international number (7-15 digits, e.g. +919876543210)',
    );
  }
  return cleaned;
}
