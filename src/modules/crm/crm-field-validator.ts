import { BadRequestException } from '@nestjs/common';
import { CrmFieldDefinition, CrmFieldType } from '@prisma/client';
import { normalizePhoneNumber } from './crm.constants.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function extractOptionValues(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && 'value' in item) {
        return String((item as { value: unknown }).value);
      }
      return '';
    })
    .filter(Boolean);
}

function isEmptyValue(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

export function validateFieldValue(
  fieldType: CrmFieldType,
  label: string,
  value: unknown,
  options?: unknown,
): unknown {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  switch (fieldType) {
    case 'TEXT': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be text`);
      }
      const trimmed = value.trim();
      if (trimmed.length > 500) {
        throw new BadRequestException(`${label} must be at most 500 characters`);
      }
      return trimmed;
    }
    case 'TEXTAREA': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be text`);
      }
      const trimmed = value.trim();
      if (trimmed.length > 4000) {
        throw new BadRequestException(`${label} must be at most 4000 characters`);
      }
      return trimmed;
    }
    case 'NUMBER': {
      const num = typeof value === 'number' ? value : Number(value);
      if (typeof value === 'boolean' || Number.isNaN(num) || !Number.isFinite(num)) {
        throw new BadRequestException(`${label} must be a valid number`);
      }
      return num;
    }
    case 'EMAIL': {
      if (typeof value !== 'string' || !EMAIL_RE.test(value.trim())) {
        throw new BadRequestException(`${label} must be a valid email address`);
      }
      return value.trim().toLowerCase();
    }
    case 'PHONE': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be a phone number string`);
      }
      return normalizePhoneNumber(value);
    }
    case 'DATE': {
      if (typeof value !== 'string' || !DATE_RE.test(value.trim())) {
        throw new BadRequestException(`${label} must be a valid date (YYYY-MM-DD)`);
      }
      const parsed = new Date(`${value.trim()}T00:00:00.000Z`);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException(`${label} must be a valid date`);
      }
      return value.trim();
    }
    case 'DATETIME': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be a valid ISO datetime`);
      }
      const parsed = new Date(value.trim());
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException(`${label} must be a valid datetime`);
      }
      return parsed.toISOString();
    }
    case 'DROPDOWN': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be a string option`);
      }
      const allowed = extractOptionValues(options);
      if (allowed.length > 0 && !allowed.includes(value)) {
        throw new BadRequestException(`${label} must be one of: ${allowed.join(', ')}`);
      }
      return value;
    }
    case 'MULTI_SELECT': {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        throw new BadRequestException(`${label} must be an array of option strings`);
      }
      const allowed = extractOptionValues(options);
      if (allowed.length > 0) {
        const invalid = value.filter((v) => !allowed.includes(v));
        if (invalid.length > 0) {
          throw new BadRequestException(`${label} contains invalid options: ${invalid.join(', ')}`);
        }
      }
      return Array.from(new Set(value));
    }
    case 'CHECKBOX': {
      if (typeof value !== 'boolean') {
        throw new BadRequestException(`${label} must be a boolean`);
      }
      return value;
    }
    case 'URL': {
      if (typeof value !== 'string') {
        throw new BadRequestException(`${label} must be a valid URL`);
      }
      let parsed: URL;
      try {
        parsed = new URL(value.trim());
      } catch {
        throw new BadRequestException(`${label} must be a valid URL`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new BadRequestException(`${label} must start with http:// or https://`);
      }
      return parsed.toString();
    }
    default:
      throw new BadRequestException(`Unsupported field type: ${fieldType}`);
  }
}

export function validateContactFields(
  definitions: CrmFieldDefinition[],
  standardValues: Record<string, unknown>,
  incomingCustomFields: Record<string, unknown> | undefined,
  existingCustomFields: Record<string, unknown> = {},
  isCreate = true,
): Record<string, unknown> {
  const defByKey = new Map(definitions.map((d) => [d.fieldKey, d]));

  // Reject unknown custom field keys
  if (incomingCustomFields) {
    for (const key of Object.keys(incomingCustomFields)) {
      const def = defByKey.get(key);
      if (!def || def.isBuiltIn) {
        throw new BadRequestException(`Unknown custom field key: ${key}`);
      }
    }
  }

  // Merge existing custom fields so disabled fields preserve their stored values
  const mergedCustom: Record<string, unknown> = { ...existingCustomFields };

  for (const def of definitions) {
    if (def.isBuiltIn) {
      if (!def.isEnabled) continue;
      const val = standardValues[def.fieldKey];
      if (def.isRequired && isEmptyValue(val)) {
        throw new BadRequestException(`${def.label} is required`);
      }
      if (!isEmptyValue(val) && def.fieldKey !== 'phone') {
        validateFieldValue(def.fieldType, def.label, val, def.options);
      }
      continue;
    }

    // Custom field
    const hasIncoming =
      incomingCustomFields !== undefined &&
      Object.prototype.hasOwnProperty.call(incomingCustomFields, def.fieldKey);

    let effectiveVal: unknown;
    if (hasIncoming) {
      effectiveVal = incomingCustomFields![def.fieldKey];
    } else if (isCreate && def.defaultValue !== null && def.defaultValue !== undefined) {
      effectiveVal = def.defaultValue;
    } else {
      effectiveVal = mergedCustom[def.fieldKey];
    }

    if (def.isEnabled && def.isRequired && isEmptyValue(effectiveVal)) {
      throw new BadRequestException(`${def.label} is required`);
    }

    if (hasIncoming || (isCreate && effectiveVal !== undefined)) {
      const validated = validateFieldValue(def.fieldType, def.label, effectiveVal, def.options);
      if (validated === null) {
        delete mergedCustom[def.fieldKey];
      } else {
        mergedCustom[def.fieldKey] = validated;
      }
    }
  }

  return mergedCustom;
}
