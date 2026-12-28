// Arabic-Indic (٠-٩) and Extended Arabic-Indic/Persian (۰-۹) digits mapped to
// plain ASCII 0-9 — agents typing on an Arabic keyboard often get these instead
// of ASCII digits, but prices/areas/phone numbers need ASCII for Number()
// parsing, storage, and things like tel:/wa.me links.
const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXTENDED_ARABIC_INDIC = '۰۱۲۳۴۵۶۷۸۹';

export function toEnglishDigits(value) {
  return value.replace(/[٠-٩۰-۹]/g, (char) => {
    const arabicIndex = ARABIC_INDIC.indexOf(char);
    if (arabicIndex !== -1) return String(arabicIndex);
    return String(EXTENDED_ARABIC_INDIC.indexOf(char));
  });
}

// Price and area as something Number() can read. A typed or pasted thousands
// separator ("250,000", "٢٥٠٬٠٠٠") made it NaN, which blocked submitting with
// nothing on screen to say why. ٫ is the Arabic decimal mark.
export function toPlainNumber(value) {
  let text = toEnglishDigits(value).replace(/٫/g, '.').replace(/[^0-9.]/g, '');
  // Dots used as thousands separators ("1.250.000"): keeping only the first
  // would quietly turn that into 1.25.
  if (/^\d{1,3}(\.\d{3}){2,}$/.test(text)) text = text.replace(/\./g, '');
  const [whole, ...rest] = text.split('.');
  return rest.length ? `${whole}.${rest.join('')}` : whole;
}
