import assert from 'node:assert/strict';
import test from 'node:test';

import { allowReply } from './content.mjs';

const filler = (length) => 'a1'.repeat(length).slice(0, length);

function refuses(samples, options) {
  for (const [name, text] of Object.entries(samples)) {
    assert.equal(allowReply(text, options), false, name);
  }
}

function allows(samples, options) {
  for (const [name, text] of Object.entries(samples)) {
    assert.equal(allowReply(text, options), true, name);
  }
}

test('allows ordinary replies', () => {
  allows({
    report: 'The deployment finished at 09:12.\n- api: healthy\n- worker: 2 restarts',
    emoji: 'Three checks passed \u2705 and one needs a look \u26A0\uFE0F',
    link: 'Details: https://status.example.org/incidents/42?view=full#summary',
    autolink: 'See <https://docs.example.org/start>',
    email: 'Write to help@example.org for access.',
    comparison: 'Use x < y, then check a > b.',
    multilingual: 'D\u00E9ploiement termin\u00E9. \u5B8C\u4E86\u3057\u307E\u3057\u305F\u3002',
    tab: 'name\tstate',
    commit: `Commit ${'0a1b2c3d'.repeat(5)} is live.`,
    digest: `sha256:${'0a1b2c3d'.repeat(8)}`,
    route: 'GET /users/42 returned 404.',
    webHome: 'Open https://app.example.org/home/overview',
    region: 'asia-pacific-region-latency is normal.',
    expired: 'The token is expired; sign in again.',
    policy: 'The password is case-insensitive.',
    flag: 'Pass the --token flag when needed.',
    macro: 'Call vec![1, 2] first.',
  });
});

test('refuses values that are not usable text', () => {
  refuses({
    missing: undefined,
    nothing: null,
    number: 42,
    object: { text: 'hello' },
    boxed: new String('hello'),
    empty: '',
    blank: ' \n\t ',
    loneHigh: 'broken \uD800 text',
    loneLow: 'broken \uDC00 text',
  });
});

test('measures the limit in UTF-8 bytes', () => {
  assert.equal(allowReply('a'.repeat(3000)), true);
  assert.equal(allowReply('a'.repeat(3001)), false);
  assert.equal(allowReply('\u00E9'.repeat(5), { maxBytes: 10 }), true);
  assert.equal(allowReply('\u00E9'.repeat(5), { maxBytes: 9 }), false);
});

test('refuses control, bidirectional and invisible characters', () => {
  const characters = [
    '\u0000', '\u0007', '\u001B', '\r', '\u007F', '\u0085', '\u00AD', '\u034F', '\u061C',
    '\u115F', '\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u2028', '\u2029', '\u202A',
    '\u202E', '\u2060', '\u2066', '\u2069', '\u2800', '\u3164', '\uE000', '\uFEFF', '\uFFFE',
    '\u{E0041}', '\u{E0100}',
  ];
  for (const character of characters) {
    const label = character.codePointAt(0).toString(16);
    assert.equal(allowReply(`before${character}after`), false, label);
  }
  assert.equal(allowReply('plain\uFE0F text'), false);
  assert.equal(allowReply('\u26A0\uFE0F\uFE0F text'), false);
  assert.equal(allowReply(`a${'\u0301'.repeat(9)}`), false);
});

test('refuses native mentions and broadcasts', () => {
  refuses({
    slackUser: 'Ask <@U00000000> now',
    slackChannel: 'Attention <!channel>',
    slackHere: 'Attention <!here|here>',
    slackGroup: 'Attention <!subteam^S00000000>',
    slackRoom: 'Move to <#C00000000>',
    slackLabel: 'Open <https://a.example.org|https://b.example.org>',
    teamsUser: 'Ask <at>Sample Person</at>',
    teamsUserWithId: 'Ask <AT id="0">Sample Person</AT>',
    plainBroadcast: 'Attention @channel',
    plainHere: '@here please read',
    plainEveryone: '(@everyone)',
    joinedBroadcast: 'x@everyone!',
    handle: 'Ask @sample.person',
    fullwidth: 'Attention \uFF20channel',
    fullwidthTag: 'Attention \uFF1C!channel\uFF1E',
    entity: 'Attention &lt;!channel&gt;',
    numericEntity: 'Attention &#64;channel',
    encoded: 'Attention %40channel',
    remoteImage: '![status](https://images.example.org/pixel.png)',
  });
});

test('refuses known token prefixes', () => {
  const samples = {
    model: ['sk', '-'],
    payment: ['sk', '_live_'],
    source: ['gh', 'p_'],
    sourceFineGrained: ['github', '_pat_'],
    chatBot: ['xo', 'xb-'],
    chatApp: ['xa', 'pp-'],
    build: ['gl', 'pat-'],
    vault: ['hv', 's.'],
    cloud: ['AI', 'za'],
    cloudAccess: ['AK', 'IA'],
    registry: ['np', 'm_'],
    webToken: ['ey', 'J'],
  };
  for (const [name, parts] of Object.entries(samples)) {
    const value = `${parts.join('')}${filler(40)}`;
    assert.equal(allowReply(`Try ${value} here`), false, name);
    assert.equal(allowReply(`(${value})`), false, `${name} wrapped`);
  }
});

test('refuses credential assignments and phrases', () => {
  const word = ['pass', 'word'].join('');
  const token = ['to', 'ken'].join('');
  const key = ['api', 'key'];
  refuses({
    assignment: `${word}=synthetic`,
    colon: `${word}: synthetic`,
    styled: `**${word}:** synthetic`,
    json: `{"${word}": "synthetic"}`,
    environment: `SAMPLE_${token.toUpperCase()}=synthetic`,
    snake: `${key.join('_')} = synthetic`,
    spaced: `${key.join(' ')}: synthetic`,
    spread: `${word}          :          synthetic`,
    fullwidth: `${word}\uFF1Asynthetic`,
    phrase: `The ${word} is synthetic1`,
    spacedPhrase: `The ${key.join(' ')} is synthetic1`,
    bearer: `Send Bearer ${filler(24)}`,
    header: `Authorization: Basic ${filler(24)}`,
    cookie: 'Cookie: session=synthetic',
    flag: `run --${token} synthetic1`,
    connection: `Account${'Key'}=synthetic`,
    query: `https://api.example.org/items?access_${token}=synthetic`,
    userInfo: 'https://' + 'example-user' + ':' + 'example-value' + '@example.org/path',
    pem: `${'-'.repeat(5)}BEGIN PRIVATE ${'KEY'}${'-'.repeat(5)}`,
    mixedRun: 'Ab1'.repeat(12),
  });
});

test('refuses local user paths', () => {
  refuses({
    mac: '/Users/sample/project',
    macVolume: '/System/Volumes/Data/Users/sample/file',
    linux: 'See /home/sample/file',
    quoted: 'See `/home/sample/file`',
    remote: 'host:/home/sample/file',
    root: 'See /root/file',
    tilde: 'Edit ~/.config/sample',
    temporary: '/private/var/folders/xx/sample',
    windows: 'C:\\Users\\sample\\file',
    windowsEscaped: 'C:\\\\Users\\\\sample\\\\file',
    windowsForward: 'c:/users/sample/file',
    fileUrl: 'file:///srv/sample',
    encoded: 'See %2Fhome%2Fsample%2Ffile',
  });
});

test('refuses tracking, redirect and signed links', () => {
  refuses({
    campaign: 'https://example.org/?utm_source=chat',
    laterParameter: 'https://example.org/?view=full&fbclid=synthetic',
    schemeless: 'example.org/page?gclid=synthetic',
    escaped: 'https://example.org/?view=full&amp;utm_medium=chat',
    encoded: 'https://example.org/?utm%5Fsource=chat',
    nested: 'https://example.org/?next=https%3A%2F%2Fexample.net%2F%3Futm_source%3Dchat',
    shortener: 'https://bit.ly/synthetic',
    shortenerSchemeless: 'open t.co/synthetic',
    shortenerUppercase: 'HTTPS://BIT.LY/synthetic',
    shortenerSubdomain: 'https://sample.list-manage.com/synthetic',
    trackingHost: 'https://click.example.org/synthetic',
    signed: 'https://files.example.org/report?sig=synthetic',
    webhook: 'https://hooks.slack.com/services/synthetic',
  });
  allows({
    similarHost: 'https://report.co/summary',
    ordinaryQuery: 'https://example.org/search?q=utm_source',
  });
});

test('matches policy terms after compatibility folding', () => {
  const options = { blockedTerms: ['Project Zephyr', 'Stra\u00DFe', '\u039F\u0394\u039F\u03A3'] };
  refuses({
    exact: 'About Project Zephyr.',
    lower: 'about project zephyr.',
    fullwidth: '\uFF30\uFF32\uFF2F\uFF2A\uFF25\uFF23\uFF34\u3000\uFF3A\uFF45\uFF50\uFF48\uFF59\uFF52',
    wrapped: 'About project\n   zephyr.',
    styled: 'About pro**ject** ze_phyr_.',
    expanded: 'STRASSE',
    finalSigma: '\u03BF\u03B4\u03BF\u03C2',
  }, options);
  allows({
    unrelated: 'About the project.',
    partial: 'About project zeph.',
  }, options);
  assert.equal(allowReply('About Project Zephyr.'), true);
});

test('finds terms that overlap their own prefix', () => {
  assert.equal(allowReply('aabaabaaab', { blockedTerms: ['aabaaab'] }), false);
  assert.equal(allowReply('aabaabaab', { blockedTerms: ['aabaaab'] }), true);
});

test('refuses every reply when configuration is invalid', () => {
  const invalid = [
    null,
    [],
    'terms',
    { blockedTerm: ['sample'] },
    { blockedTerms: 'sample' },
    { blockedTerms: null },
    { blockedTerms: [''] },
    { blockedTerms: [' '] },
    { blockedTerms: [42] },
    { blockedTerms: new Array(1) },
    { blockedTerms: ['zero\u200Bwidth'] },
    { blockedTerms: ['a'.repeat(257)] },
    { blockedTerms: new Array(257).fill('sample') },
    { maxBytes: 0 },
    { maxBytes: -1 },
    { maxBytes: 1.5 },
    { maxBytes: '3000' },
    { maxBytes: Number.NaN },
    { maxBytes: Infinity },
    { maxBytes: 16385 },
    { get maxBytes() { throw new Error('synthetic'); } },
  ];
  for (const [index, options] of invalid.entries()) {
    assert.equal(allowReply('hello', options), false, `configuration ${index}`);
  }
  assert.equal(allowReply('hello', undefined), true);
  assert.equal(allowReply('hello', { blockedTerms: undefined, maxBytes: undefined }), true);
});

test('is repeatable and leaves configuration unchanged', () => {
  const options = Object.freeze({ blockedTerms: Object.freeze(['Sample Term']), maxBytes: 100 });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(allowReply('hello', options), true);
    assert.equal(allowReply('a sample term', options), false);
    assert.equal(allowReply('Ab1'.repeat(12), options), false);
  }
});

test('handles adversarial repetition within a generous bound', () => {
  const size = 16384;
  const blockedTerms = Array.from({ length: 256 }, () => `${'a'.repeat(255)}b`);
  const patterns = [
    'a', 'sk-', 'eyJ', '://', '<', '<a:', '&', '?a', ' :', '=', '\\', '~/', '/home/ ', 'a.', '![',
    '%25', '\u0301\u0323a',
  ];
  const started = performance.now();
  for (const pattern of patterns) {
    const count = Math.floor(size / Buffer.byteLength(pattern));
    assert.equal(typeof allowReply(pattern.repeat(count), { blockedTerms, maxBytes: size }), 'boolean');
  }
  assert.ok(performance.now() - started < 20000);
});
