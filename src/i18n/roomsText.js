// "2 rooms" with Arabic numeral-noun agreement, same rule as pluralPhotos.js:
// one and two are a word of their own, not a numeral plus غرف. `rooms` is one
// of the strings the listing form stores: '1' to '4', or '5+'.
export function roomsText(rooms, language) {
  if (language !== 'ar') return `${rooms} ${String(rooms) === '1' ? 'room' : 'rooms'}`;
  if (String(rooms) === '1') return 'غرفة';
  if (String(rooms) === '2') return 'غرفتان';
  return `${rooms} غرف`;
}
