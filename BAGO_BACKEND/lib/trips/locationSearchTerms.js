// Keep city components when the query includes a street or neighborhood.
// A country in a city query must not match every trip in that country.
export function locationSearchTerms(location, country) {
  const normalize = value => String(value || '').trim().toLowerCase();
  const countries = new Set(String(country || '').split(',').map(normalize).filter(Boolean));
  const parts = String(location || '').split(',').map(normalize).filter(Boolean);
  const cities = [...new Set(parts.filter(part => !countries.has(part)))];
  return cities.length ? cities : [...countries];
}
