import { Buffer } from 'node:buffer';

const DEFAULT_MAX_BYTES = 3000;
const HARD_MAX_BYTES = 16384;
const MAX_TERMS = 256;
const MAX_TERM_BYTES = 256;
const MAX_PARAMETER_NAME = 48;
const MIN_OPAQUE_WORD = 6;
const MIN_LONG_WORD = 20;
const MIN_CLASS_COUNT = 4;

const OPTION_NAMES = new Set(['blockedTerms', 'maxBytes']);

const EMOJI_PRESENTATION = /(\p{Extended_Pictographic})️/gu;
const UNSAFE_CHARACTER = /(?![\n\t])[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}⠀]/u;
const STACKED_MARKS = /\p{M}{9}/u;

const NATIVE_TAGS = ['<@', '<!', '<#', '<at>', '<at ', '</at', '<a ', '<img'];
const HANDLE = /(?:^|[^a-z0-9])@[\p{L}\p{N}_[{]/u;
const BROADCAST = /@(?:channel|here|everyone)(?![a-z0-9-]|\.[a-z0-9])/;
const MASKED_LINK = /<[a-z]+:[^<>|\n]*\|/;

const TOKEN_PREFIXES = [
  ['sk-', 8, false],
  ['sk_live_', 8, false],
  ['sk_test_', 8, false],
  ['rk_live_', 8, false],
  ['rk_test_', 8, false],
  ['ghp_', 8, false],
  ['gho_', 8, false],
  ['ghu_', 8, false],
  ['ghs_', 8, false],
  ['ghr_', 8, false],
  ['github_pat_', 8, false],
  ['xoxa-', 8, false],
  ['xoxb-', 8, false],
  ['xoxe-', 8, false],
  ['xoxo-', 8, false],
  ['xoxp-', 8, false],
  ['xoxr-', 8, false],
  ['xoxs-', 8, false],
  ['xoxe.', 8, false],
  ['xapp-', 8, false],
  ['glpat-', 8, false],
  ['glptt-', 8, false],
  ['gldt-', 8, false],
  ['glrt-', 8, false],
  ['dckr_pat_', 8, false],
  ['whsec_', 8, false],
  ['age-secret-key-', 8, false],
  ['eyj', 16, false],
  ['hvs.', 16, false],
  ['hvb.', 16, false],
  ['hvr.', 16, false],
  ['ya29.', 16, false],
  ['sg.', 16, false],
  ['pypi-', 16, false],
  ['aiza', 30, false],
  ['akia', 16, true],
  ['asia', 16, true],
  ['npm_', 30, true],
];

const SECRET_WORDS = [
  'token',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'credential',
  'apikey',
  'privatekey',
  'accesskey',
  'accountkey',
  'sharedaccesssignature',
];
const SECRET_HEADERS = new Set(['authorization', 'proxyauthorization', 'cookie', 'setcookie']);
const KEY_QUALIFIERS = new Set(['api', 'private', 'access', 'secret', 'signing', 'encryption', 'account']);
const LINKING_VERBS = new Set(['is', 'was', 'are']);
const KEY_GAPS = new Set([' ', '\t', '\n', '"', "'", '`', '*', '\\', ']', ')']);
const VALUE_GAPS = new Set([
  ' ', '\t', '\n', '"', "'", '`', '*', '\\', '[', '(', '{', '<', '>', ':', '=',
]);
const WORD_EDGES = new Set([
  '.', ',', ';', ':', '!', '?', '(', ')', '[', ']', '{', '}', '<', '>', '"', "'", '`', '*',
]);
const OPAQUE_CHARACTER = /[0-9=@#$%^&+~]/;
const LONG_RUN = /[A-Za-z0-9_+-]{32,}/g;

const SHARED_USER_ROOTS = [
  '/var/folders/',
  '/run/user/',
  '/var/home/',
  '/export/home/',
  '/usr/home/',
  'file:/',
];
const ANCHORED_USER_ROOTS = ['/home/', '/root/', '~/'];
const WINDOWS_USER_ROOTS = ['\\users\\', '\\home\\', '\\documents and settings\\', ':/users/'];

const PARAMETER_STARTS = new Set(['?', '&', ';', '#']);
const LINK_PARAMETER_PREFIXES = [
  'utm_', 'mtm_', 'matomo_', 'hsa_', 'oly_', 'vero_', '_hs', 'trk_', 'x-amz-', 'x-goog-',
];
const LINK_PARAMETERS = new Set([
  '_ga', '_gl', 'cmpid', 'dclid', 'epik', 'fbclid', 'gbraid', 'gclid', 'gclsrc', 'hsctatracking',
  'igsh', 'igshid', 'irclickid', 'li_fat_id', 'mc_cid', 'mc_eid', 'mkt_tok', 'msclkid',
  'pk_campaign', 'pk_kwd', 'pk_medium', 'pk_source', 'rb_clickid', 'ref_src', 'ref_url', 's_cid',
  'sas', 'sig', 'signature', 'trk', 'ttclid', 'twclid', 'wbraid', 'wickedid', 'yclid',
]);
const REDIRECT_HOSTS = [
  'awstrack.me', 'bit.ly', 'buff.ly', 'cutt.ly', 'doubleclick.net', 'goo.gl', 'is.gd',
  'l.facebook.com', 'list-manage.com', 'lnkd.in', 'ow.ly', 'rb.gy', 'rebrand.ly',
  'safelinks.protection.outlook.com', 'sendgrid.net', 't.co', 't.ly', 'tinyurl.com',
  'urldefense.com', 'urldefense.proofpoint.com',
];
const TRACKING_LABELS = new Set(['click', 'clicks', 'track', 'tracking', 'trk']);
const PRIVATE_LINK_PARTS = [
  'google.com/url?',
  'facebook.com/l.php?',
  'hooks.slack.com/',
  'webhook.office.com/',
  '/webhookb2/',
  '/api/webhooks/',
];
const HOST_RUN = /[a-z0-9.-]+/g;

function isAlphanumeric(character) {
  return character !== undefined
    && ((character >= 'a' && character <= 'z') || (character >= '0' && character <= '9'));
}

function isNameCharacter(character) {
  return isAlphanumeric(character) || character === '_' || character === '-' || character === '.';
}

function readOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    return null;
  }
  if (!Object.keys(options).every((name) => OPTION_NAMES.has(name))) {
    return null;
  }
  const { blockedTerms = [], maxBytes = DEFAULT_MAX_BYTES } = options;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > HARD_MAX_BYTES) {
    return null;
  }
  if (!Array.isArray(blockedTerms) || blockedTerms.length > MAX_TERMS) {
    return null;
  }
  const terms = [];
  for (let index = 0; index < blockedTerms.length; index += 1) {
    const term = blockedTerms[index];
    if (!isBoundedText(term, MAX_TERM_BYTES)) {
      return null;
    }
    const visible = withoutEmojiPresentation(term);
    if (UNSAFE_CHARACTER.test(visible)) {
      return null;
    }
    const folded = fold(visible).trim();
    if (folded === '') {
      return null;
    }
    terms.push(folded);
  }
  return { terms, maxBytes };
}

function isBoundedText(value, maxBytes) {
  return typeof value === 'string'
    && value.length <= maxBytes
    && value.isWellFormed()
    && Buffer.byteLength(value, 'utf8') <= maxBytes
    && value.trim() !== '';
}

function withoutEmojiPresentation(value) {
  return value.replace(EMOJI_PRESENTATION, '$1');
}

function fold(value) {
  return value
    .normalize('NFKC')
    .toUpperCase()
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .normalize('NFKC')
    .replace(/\s+/g, ' ');
}

function contains(haystack, needle) {
  const fallback = new Uint32Array(needle.length);
  for (let index = 1, matched = 0; index < needle.length; index += 1) {
    while (matched > 0 && needle[index] !== needle[matched]) {
      matched = fallback[matched - 1];
    }
    if (needle[index] === needle[matched]) {
      matched += 1;
    }
    fallback[index] = matched;
  }
  for (let index = 0, matched = 0; index < haystack.length; index += 1) {
    while (matched > 0 && haystack[index] !== needle[matched]) {
      matched = fallback[matched - 1];
    }
    if (haystack[index] === needle[matched]) {
      matched += 1;
    }
    if (matched === needle.length) {
      return true;
    }
  }
  return false;
}

function hasBlockedTerm(text, terms) {
  if (terms.length === 0) {
    return false;
  }
  const folded = fold(text);
  const unstyled = folded.replace(/[*_~`]/g, '');
  return terms.some((term) => contains(folded, term) || contains(unstyled, term));
}

function decodeOnce(value) {
  return value
    .replace(/&(?:lt|#60|#x3c);/gi, '<')
    .replace(/&(?:commat|#64|#x40);/gi, '@')
    .replace(/%([2-7][0-9a-f])/gi, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16)));
}

function hasNativeSyntax(lower) {
  if (NATIVE_TAGS.some((tag) => lower.includes(tag))) {
    return true;
  }
  if (HANDLE.test(lower) || BROADCAST.test(lower) || MASKED_LINK.test(lower)) {
    return true;
  }
  const image = lower.indexOf('![');
  return image !== -1 && lower.includes('](', image);
}

function hasTokenRun(lower, start, minimum, strict) {
  for (let index = start; index < start + minimum; index += 1) {
    const character = lower[index];
    if (!isAlphanumeric(character) && (strict || (character !== '_' && character !== '-'))) {
      return false;
    }
  }
  return true;
}

function hasKnownToken(lower) {
  for (const [prefix, minimum, strict] of TOKEN_PREFIXES) {
    let at = lower.indexOf(prefix);
    while (at !== -1) {
      if (!isAlphanumeric(lower[at - 1]) && hasTokenRun(lower, at + prefix.length, minimum, strict)) {
        return true;
      }
      at = lower.indexOf(prefix, at + 1);
    }
  }
  return false;
}

function hasMixedLongRun(view) {
  for (const [run] of view.matchAll(LONG_RUN)) {
    let upper = 0;
    let lower = 0;
    let digits = 0;
    for (const character of run) {
      if (character >= 'A' && character <= 'Z') {
        upper += 1;
      } else if (character >= 'a' && character <= 'z') {
        lower += 1;
      } else if (character >= '0' && character <= '9') {
        digits += 1;
      }
    }
    if (Math.min(upper, lower, digits) >= MIN_CLASS_COUNT) {
      return true;
    }
  }
  return false;
}

function namesSecret(previous, word) {
  const compact = word.replace(/[-_.]/g, '');
  if (SECRET_HEADERS.has(compact) || SECRET_WORDS.some((name) => compact.includes(name))) {
    return true;
  }
  return (compact === 'key' || compact === 'keys')
    && KEY_QUALIFIERS.has(previous.replace(/[-_.]/g, ''));
}

function hasValue(lower, start) {
  let index = start;
  while (index < lower.length && VALUE_GAPS.has(lower[index])) {
    index += 1;
  }
  return index < lower.length;
}

function hasSecretAssignment(lower) {
  let previous = '';
  let word = '';
  let index = 0;
  while (index < lower.length) {
    const character = lower[index];
    if (isNameCharacter(character)) {
      const start = index;
      while (isNameCharacter(lower[index])) {
        index += 1;
      }
      previous = word;
      word = lower.slice(start, index);
      continue;
    }
    index += 1;
    if (KEY_GAPS.has(character)) {
      continue;
    }
    if ((character === ':' || character === '=')
      && word !== ''
      && namesSecret(previous, word)
      && hasValue(lower, index)) {
      return true;
    }
    previous = '';
    word = '';
  }
  return false;
}

function trimWord(word) {
  let start = 0;
  let end = word.length;
  while (start < end && WORD_EDGES.has(word[start])) {
    start += 1;
  }
  while (end > start && WORD_EDGES.has(word[end - 1])) {
    end -= 1;
  }
  return word.slice(start, end);
}

function isOpaque(word) {
  return word.length >= MIN_LONG_WORD
    || (word.length >= MIN_OPAQUE_WORD && OPAQUE_CHARACTER.test(word));
}

function hasSecretPhrase(lower) {
  const words = lower.split(/\s+/).map(trimWord);
  for (let index = 0; index + 1 < words.length; index += 1) {
    const word = words[index];
    const introducesSecret = word === 'bearer'
      || (word.startsWith('--') && namesSecret('', word))
      || (LINKING_VERBS.has(word)
        && index > 0
        && namesSecret(words[index - 2] ?? '', words[index - 1]));
    if (introducesSecret && isOpaque(words[index + 1])) {
      return true;
    }
  }
  return false;
}

function hasCredential(view, lower) {
  return lower.includes('-----begin')
    || hasKnownToken(lower)
    || hasMixedLongRun(view)
    || hasSecretAssignment(lower)
    || hasSecretPhrase(lower);
}

function hasUserPath(view, lower) {
  if (view.includes('/Users/') || SHARED_USER_ROOTS.some((root) => lower.includes(root))) {
    return true;
  }
  const windows = lower.replace(/\\+/g, '\\');
  if (WINDOWS_USER_ROOTS.some((root) => windows.includes(root))) {
    return true;
  }
  for (const root of ANCHORED_USER_ROOTS) {
    let at = lower.indexOf(root);
    while (at !== -1) {
      const next = lower[at + root.length];
      if (!isNameCharacter(lower[at - 1]) && next !== undefined && next.trim() !== '') {
        return true;
      }
      at = lower.indexOf(root, at + 1);
    }
  }
  return false;
}

function hasLinkParameter(lower) {
  for (let index = 0; index < lower.length; index += 1) {
    if (!PARAMETER_STARTS.has(lower[index])) {
      continue;
    }
    const start = index + 1;
    let end = start;
    while (end - start < MAX_PARAMETER_NAME && isNameCharacter(lower[end])) {
      end += 1;
    }
    if (lower[end] !== '=') {
      continue;
    }
    const name = lower.slice(start, end);
    if (LINK_PARAMETERS.has(name) || LINK_PARAMETER_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

function hasUserInfo(lower) {
  let at = lower.indexOf('://');
  while (at !== -1) {
    let index = at + 3;
    while (index < lower.length && !'/?# \t\n'.includes(lower[index])) {
      if (lower[index] === '@') {
        return true;
      }
      index += 1;
    }
    at = lower.indexOf('://', at + 3);
  }
  return false;
}

function hasTrackingHost(lower) {
  for (const match of lower.matchAll(HOST_RUN)) {
    const start = match.index;
    const next = lower[start + match[0].length];
    const linked = (start >= 2 && lower.startsWith('//', start - 2))
      || next === '/' || next === ':' || next === '?';
    if (!linked) {
      continue;
    }
    const host = trimWord(match[0]);
    if (REDIRECT_HOSTS.some((name) => host === name || host.endsWith(`.${name}`))) {
      return true;
    }
    const labels = host.split('.');
    if (labels.length >= 3 && TRACKING_LABELS.has(labels[0])) {
      return true;
    }
  }
  return false;
}

function hasUnsafeLink(lower) {
  return PRIVATE_LINK_PARTS.some((part) => lower.includes(part))
    || hasLinkParameter(lower)
    || hasUserInfo(lower)
    || hasTrackingHost(lower);
}

function isUnsafeView(view) {
  const lower = view.toLowerCase();
  return hasNativeSyntax(lower)
    || hasCredential(view, lower)
    || hasUserPath(view, lower)
    || hasUnsafeLink(lower);
}

function evaluate(text, options) {
  const config = readOptions(options);
  if (config === null || !isBoundedText(text, config.maxBytes)) {
    return false;
  }
  const visible = withoutEmojiPresentation(text);
  if (UNSAFE_CHARACTER.test(visible) || STACKED_MARKS.test(visible)) {
    return false;
  }
  const normalized = visible.normalize('NFKC');
  if (normalized.length > visible.length * 2 + 64) {
    return false;
  }
  const views = new Set([visible, normalized, decodeOnce(decodeOnce(normalized))]);
  for (const view of views) {
    if (isUnsafeView(view)) {
      return false;
    }
  }
  return !hasBlockedTerm(visible, config.terms);
}

export function allowReply(text, options = {}) {
  try {
    return evaluate(text, options);
  } catch {
    return false;
  }
}
