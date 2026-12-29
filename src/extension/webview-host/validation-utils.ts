/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- This module is the webview I/O decoder and must inspect untrusted message representations. */
import { isDesktopSessionPaneSide, isPermissionMode } from '../../shared/protocol';
import type { DesktopSessionPaneSide, PermissionMode } from '../../shared/protocol';
import { MAX_NATIVE_PDF_TOTAL_BYTES } from '../../shared/native-pdf';

export const MAX_PATH_LENGTH = 4096;
export const MAX_QUERY_LENGTH = 2048;
export const MAX_NATIVE_PDF_BASE64_LENGTH = Math.ceil(MAX_NATIVE_PDF_TOTAL_BYTES / 3) * 4;
export const MAX_RALPH_ID_LENGTH = 512;

export function getBase64DecodedSize(value: string): number | null {
  if (value.length === 0) return 0;
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export function getString(value: unknown) {
  return typeof value === 'string' ? value : null;
}

export function getBoundedString(value: unknown, maxLength: number, allowEmpty = false) {
  if (typeof value !== 'string') return null;
  if ((!allowEmpty && value.length === 0) || value.length > maxLength) return null;
  return value;
}

export function getOptionalBoundedString(value: unknown, maxLength: number) {
  if (value === undefined || value === null) return undefined;
  return getBoundedString(value, maxLength) || undefined;
}

export function parseOptionalSessionId(
  value: unknown
): { valid: true; value: string | null | undefined } | { valid: false } {
  if (value === undefined || value === null) return { valid: true, value };
  const sessionId = getBoundedString(value, 512);
  return sessionId ? { valid: true, value: sessionId } : { valid: false };
}

export function getSafeInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function getBoundedInteger(value: unknown, min: number, max: number) {
  const number = getSafeInteger(value);
  return number !== null && number >= min && number <= max ? number : null;
}

export function getBoundedNumber(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

export function getNullableSafeInteger(value: unknown) {
  if (value === null) return null;
  return getSafeInteger(value) ?? undefined;
}

export function hasOwn<T extends object>(object: T, key: PropertyKey): key is keyof T {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function getDesktopSessionPaneSide(value: unknown): DesktopSessionPaneSide | null {
  return isDesktopSessionPaneSide(value) ? value : null;
}

export function getPermissionMode(value: unknown): PermissionMode | null {
  return isPermissionMode(value) ? value : null;
}

export const MAX_DROPPED_CONTENT_NAME_LENGTH = 512;
export function isSafeRecordKey(value: string, maxLength = MAX_RALPH_ID_LENGTH) {
  return (
    value.length > 0 &&
    value.length <= maxLength &&
    value !== '__proto__' &&
    value !== 'prototype' &&
    value !== 'constructor'
  );
}
