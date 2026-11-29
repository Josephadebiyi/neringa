// Profiles store the country as a display name ("Nigeria"); campaigns, flags
// and fee rules are keyed by ISO-3166 alpha-2 ("NG"). This converts either form.

const ALIASES = {
  UK: 'GB', 'UNITED KINGDOM': 'GB', 'GREAT BRITAIN': 'GB', ENGLAND: 'GB', SCOTLAND: 'GB', WALES: 'GB',
  USA: 'US', 'UNITED STATES OF AMERICA': 'US', AMERICA: 'US',
  "COTE D'IVOIRE": 'CI', 'IVORY COAST': 'CI',
};

let nameToCode = null;

function buildNameIndex() {
  const index = new Map();
  if (typeof Intl === 'undefined' || !Intl.DisplayNames) return index;
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  for (let a = 65; a <= 90; a += 1) {
    for (let b = 65; b <= 90; b += 1) {
      const code = String.fromCharCode(a, b);
      let name;
      try { name = names.of(code); } catch { continue; }
      if (name && name !== code) index.set(name.toUpperCase(), code);
    }
  }
  return index;
}

export function toCountryCode(value) {
  if (!value) return null;
  const raw = String(value).trim().toUpperCase();
  if (!raw) return null;
  if (ALIASES[raw]) return ALIASES[raw];
  if (/^[A-Z]{2}$/.test(raw)) return raw;
  nameToCode ||= buildNameIndex();
  return nameToCode.get(raw) || null;
}
