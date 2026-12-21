/**
 * THE APP LANGUAGE REGISTRY — UI localization registry for LearnHarness.
 * UI-only scope: agent prompts and instructions are intentionally untouched.
 *
 * Browser-safe: pure data + logic, no node imports.
 */

import { en, type Dictionary, type TranslationKey } from "./i18n/en/index.ts";
import { ar } from "./i18n/ar/index.ts";

export type { Dictionary, TranslationKey };

export type TextDirection = "ltr" | "rtl";

export const APP_LANGUAGES = [
	{ id: "en", label: "English", dir: "ltr" as TextDirection },
	{ id: "ar", label: "العربية", dir: "rtl" as TextDirection },
] as const satisfies readonly { id: string; label: string; dir: TextDirection }[];

export type AppLanguage = (typeof APP_LANGUAGES)[number]["id"];

export const DEFAULT_LANGUAGE: AppLanguage = "ar";

export function isAppLanguage(value: unknown): value is AppLanguage {
	return APP_LANGUAGES.some((lang) => lang.id === value);
}

export function getLanguageDirection(language: AppLanguage): TextDirection {
	return APP_LANGUAGES.find((lang) => lang.id === language)?.dir ?? "ltr";
}

/** Per-language variants of one text; English is required, the rest fall back to it. */
export type Localized<T> = { en: T } & Partial<Record<AppLanguage, T>>;

export function pickLocalized<T>(map: Localized<T>, language: AppLanguage = DEFAULT_LANGUAGE): T {
	return map[language] ?? map.en;
}

/** Every registered language's UI dictionary. */
export const DICTIONARIES: Record<AppLanguage, Dictionary> = { en, ar };

/** The UI copy for `key` in `language`, with `{name}` placeholders filled from `vars`. */
export function translate(language: AppLanguage, key: TranslationKey, vars?: Record<string, string | number>): string {
	const text = DICTIONARIES[language]?.[key] ?? en[key];
	if (!vars) return text;
	return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
