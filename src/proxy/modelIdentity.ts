/**
 * Model identity helpers shared by the proxy and the background-routing module.
 * Extracted from proxy.ts so both can use them without a circular import;
 * proxy.ts re-exports these for existing callers.
 */

export interface CustomModel {
  name: string;
  displayName: string;
  description: string;
  provider: string;
  apiKey: string;
  apiUrl: string;
  externalModelName: string;
  allowUnauthorized?: boolean;
  encrypted?: boolean;
  _slug?: string;
  timeout?: number;
  maxRetries?: number;
  reasoningEffort?: string;
  maxOutputTokens?: number;
}

export function generateModelPlaceholderId(model: CustomModel): string {
  const input = (model.displayName || model.name || 'custom-model').toLowerCase();
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) + hash + input.charCodeAt(i);
    hash = hash >>> 0;
  }
  const placeholderNum = 400 + (Math.abs(hash) % 200);
  return `MODEL_PLACEHOLDER_M${placeholderNum}`;
}

export function toSlug(model: CustomModel): string {
  const base = (model.externalModelName || model.name)
    .replace(/^models\//, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  const effort = (model.reasoningEffort || '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return effort ? `custom-${base}-${effort}` : `custom-${base}`;
}
