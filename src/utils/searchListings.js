import { translations } from '../i18n/translations';
import { CITIES, DISTRICTS } from '../data/districts';
import { LISTING_TYPE_LABEL_KEYS, PROPERTY_TYPE_LABEL_KEYS } from '../data/propertyTypes';
import { toEnglishDigits } from './digits';

const CITY_KEYS = Object.fromEntries(CITIES.map((item) => [item.key, item.labelKey]));
const DISTRICT_KEYS = Object.fromEntries(DISTRICTS.map((item) => [item.key, item.labelKey]));

// People type Arabic without hamzas, with ه for ة or ي for ى, and rarely with
// vowel marks, so both sides are reduced to the same plain letters.
export function normalizeForSearch(text) {
  return toEnglishDigits(String(text ?? ''))
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

// Everything a card or the detail screen says in words. Place and type names
// go in in both languages: the same listing is found whichever one is typed.
function searchableText(listing) {
  const labelKeys = [
    CITY_KEYS[listing.city],
    DISTRICT_KEYS[listing.district],
    PROPERTY_TYPE_LABEL_KEYS[listing.propertyType],
    LISTING_TYPE_LABEL_KEYS[listing.listingType],
  ].filter(Boolean);
  return normalizeForSearch(
    [
      listing.title,
      listing.description,
      ...labelKeys.flatMap((key) => [translations.ar[key], translations.en[key]]),
    ].join(' ')
  );
}

/** True when every word typed appears somewhere in the listing. */
export function listingMatchesSearch(listing, query) {
  const words = normalizeForSearch(query).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const text = searchableText(listing);
  return words.every((word) => text.includes(word));
}
