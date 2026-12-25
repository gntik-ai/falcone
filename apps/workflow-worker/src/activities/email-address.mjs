// Bare ASCII mailbox (no display name, no quoting, no SMTPUTF8). The strict alphabet excludes
// spaces, angle brackets and control characters, so an address cannot inject a command or header.
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const ADDRESS = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})*$`);

export function isEmailAddress(value) {
  return typeof value === 'string' && value.length <= 254 && value.indexOf('@') <= 64 && ADDRESS.test(value);
}
