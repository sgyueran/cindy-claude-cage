'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CageError } = require('../plugin/lib/constants');
const {
  parseSharedProjects,
  resolveSharedCwd,
  mapHostToGuestPath,
  mapGuestToHostPath,
  remapToolInputPaths,
  extractToolLocations,
} = require('../plugin/lib/path-map');
const {
  remapGuestPathsInText,
  createStreamingGuestPathRemapper,
} = require('../plugin/lib/claude-stream');

function makeMockFs(realMap, symlinkSet = new Set()) {
  const lowerReal = new Map();
  for (const [k, v] of Object.entries(realMap)) {
    lowerReal.set(k.toLowerCase(), v);
  }
  const lowerSym = new Set([...symlinkSet].map((s) => s.toLowerCase()));
  return {
    lstatSync(p) {
      const key = p.replace(/\\+$/, '').toLowerCase();
      if (!lowerReal.has(key) && !lowerSym.has(key)) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return {
        isDirectory: () => true,
        isSymbolicLink: () => lowerSym.has(key),
      };
    },
    realpathSync(p) {
      const key = p.replace(/\\+$/, '').toLowerCase();
      if (!lowerReal.has(key)) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return lowerReal.get(key);
    },
  };
}

test('parseSharedProjects parses valid Windows roots and rejects unsafe paths', () => {
  const projects = parseSharedProjects([
    'D:\\AI\\1000',
    'D:\\AI\\电商\\',
    'D:\\', // root drive rejected
    'D:\\AI\\..\\secret', // traversal rejected
    'D:\\AI\\bad\x00dir', // control char rejected
    'D:\\AI\\1000', // duplicate rejected
  ]);
  assert.equal(projects.length, 2);
  assert.deepEqual(projects[0], { host: 'D:\\AI\\1000', guest: '/d/AI/1000', label: '1000' });
  assert.deepEqual(projects[1], { host: 'D:\\AI\\电商', guest: '/d/AI/电商', label: '电商' });
});

test('resolveSharedCwd maps exact and nested shared folders while preserving disk casing', () => {
  const projects = parseSharedProjects(['D:\\AI\\1000', 'D:\\AI\\1000\\SubApp']);
  const fsOps = makeMockFs({
    'D:\\AI\\1000': 'D:\\AI\\1000',
    'D:\\AI\\1000\\SubApp': 'D:\\AI\\1000\\SubApp',
    'D:\\AI\\1000\\SubApp\\Src': 'D:\\AI\\1000\\SubApp\\Src',
  });

  const resolved = resolveSharedCwd('d:\\ai\\1000\\subapp\\src', projects, { fsOps });
  assert.equal(resolved.hostRoot, 'D:\\AI\\1000\\SubApp');
  assert.equal(resolved.guestRoot, '/d/AI/1000/SubApp');
  assert.equal(resolved.hostCwd, 'D:\\AI\\1000\\SubApp\\Src');
  assert.equal(resolved.guestCwd, '/d/AI/1000/SubApp/Src');
});

test('resolveSharedCwd strictly blocks unshared directories with zero fallback', () => {
  const projects = parseSharedProjects(['D:\\AI\\1000']);
  const fsOps = makeMockFs({
    'D:\\AI\\1000': 'D:\\AI\\1000',
    'D:\\AI\\cindy-claude-cage': 'D:\\AI\\cindy-claude-cage',
  });

  assert.throws(
    () => resolveSharedCwd('D:\\AI\\cindy-claude-cage', projects, { fsOps }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );
  // Empty shared list must also block
  assert.throws(
    () => resolveSharedCwd('D:\\AI\\1000', [], { fsOps }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );
});

test('resolveSharedCwd rejects symlinks, junctions escaping shared root, and malformed paths', () => {
  const projects = parseSharedProjects(['D:\\AI\\1000']);

  // Direct symlink
  const symFs = makeMockFs(
    {
      'D:\\AI\\1000': 'D:\\AI\\1000',
      'D:\\AI\\1000\\link': 'C:\\Windows\\System32',
    },
    new Set(['D:\\AI\\1000\\link']),
  );
  assert.throws(
    () => resolveSharedCwd('D:\\AI\\1000\\link', projects, { fsOps: symFs }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );

  // Intermediate junction escaping root (realpath mismatch)
  const junctionFs = makeMockFs({
    'D:\\AI\\1000': 'D:\\AI\\1000',
    'D:\\AI\\1000\\escape': 'D:\\Private',
    'D:\\AI\\1000\\escape\\child': 'D:\\Private\\child',
  });
  assert.throws(
    () => resolveSharedCwd('D:\\AI\\1000\\escape\\child', projects, { fsOps: junctionFs }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );

  // Alternate data stream / trailing dot
  assert.throws(
    () => resolveSharedCwd('D:\\AI\\1000:ads', projects, { fsOps: junctionFs }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );
  assert.throws(
    () => resolveSharedCwd('D:\\AI\\1000\\bad. ', projects, { fsOps: junctionFs }),
    (err) => err instanceof CageError && err.issue === 'unshared-directory',
  );
});

test('bidirectional host <-> guest path translation and tool input remapping', () => {
  const mappings = [
    { hostRoot: 'D:\\AI\\1000', guestRoot: '/d/AI/1000' },
    { hostRoot: 'D:\\AI\\1000\\nested', guestRoot: '/d/AI/1000/nested' },
  ];

  assert.equal(mapHostToGuestPath('D:\\AI\\1000\\README.md', mappings), '/d/AI/1000/README.md');
  assert.equal(mapHostToGuestPath('d:/ai/1000/nested/index.js', mappings), '/d/AI/1000/nested/index.js');
  assert.equal(mapHostToGuestPath('C:\\Users\\Admin\\secret.txt', mappings), 'C:\\Users\\Admin\\secret.txt');

  assert.equal(mapGuestToHostPath('/d/AI/1000/README.md', mappings), 'D:\\AI\\1000\\README.md');
  assert.equal(mapGuestToHostPath('/d/AI/1000/nested/a/b.ts', mappings), 'D:\\AI\\1000\\nested\\a\\b.ts');
  assert.equal(mapGuestToHostPath('/etc/passwd', mappings), '/etc/passwd');
  // Traversal, backslash, and ADS segments must never remap
  assert.equal(mapGuestToHostPath('/d/AI/1000/../secret', mappings), '/d/AI/1000/../secret');
  assert.equal(
    mapGuestToHostPath('/d/AI/1000/foo\\..\\..\\Windows\\win.ini', mappings),
    '/d/AI/1000/foo\\..\\..\\Windows\\win.ini',
  );
  assert.equal(mapGuestToHostPath('/d/AI/1000/file:ads', mappings), '/d/AI/1000/file:ads');

  // Boundary-aware text remapping avoids corrupting sibling or nested prefixes
  assert.equal(
    remapGuestPathsInText('Keep /d/AI/1000-extra/index.js and /tmp/d/AI/1000/a.js, remap /d/AI/1000/ok.js', mappings),
    'Keep /d/AI/1000-extra/index.js and /tmp/d/AI/1000/a.js, remap D:\\AI\\1000\\ok.js',
  );

  const toHost = remapToolInputPaths({ file_path: '/d/AI/1000/app.js', offset: 12 }, mappings, 'toHost');
  assert.equal(toHost.changed, true);
  assert.equal(toHost.value.file_path, 'D:\\AI\\1000\\app.js');

  const backToGuest = remapToolInputPaths(toHost.value, mappings, 'toGuest');
  assert.equal(backToGuest.changed, true);
  assert.equal(backToGuest.value.file_path, '/d/AI/1000/app.js');

  const locs = extractToolLocations({ file_path: '/d/AI/1000/app.js', offset: 12 }, mappings);
  assert.deepEqual(locs, [{ path: 'D:\\AI\\1000\\app.js', line: 12 }]);
});

test('remapGuestPathsInText handles backticks, CJK punctuation, sentence periods, and unsafe/sibling boundaries', () => {
  const mappings = [
    { hostRoot: 'D:\\AI\\1000', guestRoot: '/d/AI/1000/' },
    { hostRoot: 'D:\\AI\\1000\\nested', guestRoot: '/d/AI/1000/nested' },
    { hostRoot: 'D:\\AI\\电商', guestRoot: '/d/AI/电商' },
  ];

  // Backtick-wrapped exact root and subpath
  assert.equal(remapGuestPathsInText('`/d/AI/1000`', mappings), '`D:\\AI\\1000`');
  assert.equal(remapGuestPathsInText('`/d/AI/1000/hello.txt`', mappings), '`D:\\AI\\1000\\hello.txt`');

  // Chinese punctuation boundary vs CJK sibling directory preservation
  assert.equal(remapGuestPathsInText('位于 /d/AI/电商，共 3 个文件。', mappings), '位于 D:\\AI\\电商，共 3 个文件。');
  assert.equal(remapGuestPathsInText('Keep /d/AI/电商台/a.js untouched', mappings), 'Keep /d/AI/电商台/a.js untouched');

  // Sentence-ending period after exact root vs .bak sibling preservation
  assert.equal(remapGuestPathsInText('See /d/AI/1000.', mappings), 'See D:\\AI\\1000.');
  assert.equal(remapGuestPathsInText('Keep /d/AI/1000.bak untouched', mappings), 'Keep /d/AI/1000.bak untouched');

  // Prose colon vs NTFS ADS, traversal, sibling prefix, and nested prefix
  assert.equal(remapGuestPathsInText('Contents of /d/AI/1000/hello.txt: hi', mappings), 'Contents of D:\\AI\\1000\\hello.txt: hi');
  assert.equal(
    remapGuestPathsInText(
      '/d/AI/1000-extra/index.js /tmp/d/AI/1000/a.js /d/AI/1000/../secret /d/AI/1000/file:ads /d/AI/1000:ads',
      mappings,
    ),
    '/d/AI/1000-extra/index.js /tmp/d/AI/1000/a.js /d/AI/1000/../secret /d/AI/1000/file:ads /d/AI/1000:ads',
  );
});

test('createStreamingGuestPathRemapper remaps cross-chunk paths with golden equivalence, zero latency, and bounded hold', () => {
  const mappings = [
    { hostRoot: 'D:\\AI\\1000', guestRoot: '/d/AI/1000' },
    { hostRoot: 'D:\\AI\\1000\\nested', guestRoot: '/d/AI/1000/nested' },
    { hostRoot: 'D:\\AI\\电商', guestRoot: '/d/AI/电商' },
  ];

  // Exact live reproduction chunks
  const live = createStreamingGuestPathRemapper(mappings);
  const liveChunks = ['`/d/AI/1', '000`, `Linux`', ', `jordan64`'];
  let liveOut = '';
  for (const chunk of liveChunks) liveOut += live.push(chunk);
  liveOut += live.flush();
  assert.equal(liveOut, '`D:\\AI\\1000`, `Linux`, `jordan64`');

  // Golden invariant: chunk sizes 1, 2, 3, 5, 7, 13 match remapGuestPathsInText(fullText, mappings) exactly
  const fullText = [
    'Root `/d/AI/1000`, file `/d/AI/1000/hello.txt`, nested `/d/AI/1000/nested/app.ts`.',
    '位于 /d/AI/电商，共 3 个文件。保留 /d/AI/电商台/a.js。',
    'Keep /d/AI/1000-extra/index.js, /d/AI/1000.bak, /tmp/d/AI/1000/a.js.',
    'Unsafe: /d/AI/1000/../secret and /d/AI/1000/file:ads and /d/AI/1000:ads.',
    'Contents of /d/AI/1000/hello.txt: hi. See /d/AI/1000.',
  ].join('\n');

  const expected = remapGuestPathsInText(fullText, mappings);
  assert.ok(expected.includes('`D:\\AI\\1000`'));
  assert.ok(expected.includes('`D:\\AI\\1000\\hello.txt`'));
  assert.ok(expected.includes('`D:\\AI\\1000\\nested\\app.ts`'));
  assert.ok(expected.includes('位于 D:\\AI\\电商，共 3 个文件。'));
  assert.ok(expected.includes('/d/AI/电商台/a.js'));
  assert.ok(expected.includes('/d/AI/1000-extra/index.js'));
  assert.ok(expected.includes('/d/AI/1000.bak'));
  assert.ok(expected.includes('/tmp/d/AI/1000/a.js'));
  assert.ok(expected.includes('/d/AI/1000/../secret'));
  assert.ok(expected.includes('/d/AI/1000/file:ads'));
  assert.ok(expected.includes('/d/AI/1000:ads'));
  assert.ok(expected.includes('Contents of D:\\AI\\1000\\hello.txt: hi.'));
  assert.ok(expected.endsWith('See D:\\AI\\1000.'));

  for (const size of [1, 2, 3, 5, 7, 13]) {
    const remapper = createStreamingGuestPathRemapper(mappings);
    let streamed = '';
    for (let i = 0; i < fullText.length; i += size) {
      streamed += remapper.push(fullText.slice(i, i + size));
    }
    streamed += remapper.flush();
    assert.equal(streamed, expected, `chunk size ${size} diverged from remapGuestPathsInText`);
  }

  // Zero-latency pass-through for plain text without '/'
  const plain = createStreamingGuestPathRemapper(mappings);
  assert.equal(plain.push('Hello world'), 'Hello world');
  assert.equal(plain.flush(), '');

  // Bounded hold releases over-limit non-delimited path instead of buffering unboundedly
  const bounded = createStreamingGuestPathRemapper(mappings, { maxHoldLen: 32 });
  const longPath = `/d/AI/1000/${'a'.repeat(40)}`;
  const released = bounded.push(longPath);
  assert.equal(released, `D:\\AI\\1000\\${'a'.repeat(40)}`);
  assert.equal(bounded.flush(), '');

  // Empty mappings fast pass-through
  const noop = createStreamingGuestPathRemapper([]);
  assert.equal(noop.push('/d/AI/1000'), '/d/AI/1000');
  assert.equal(noop.flush(), '');

  // reset() drops pending partial prefix and clears lookbehind state cleanly
  const resettable = createStreamingGuestPathRemapper(mappings);
  assert.equal(resettable.push('foo/d/AI/1'), 'foo/d/AI/1');
  assert.equal(resettable.push(' `/d/AI/1'), ' `');
  resettable.reset();
  assert.equal(resettable.flush(), '');
  assert.equal(resettable.push('/d/AI/1000 '), 'D:\\AI\\1000 ');
});
