import { expect, test } from 'bun:test';
import { packProblems } from '../../scripts/pack-smoke';

const goodFiles = ['package.json', 'README.md', 'dist/main.js', 'dist/main.js.map'];
const goodManifest = { version: '0.5.3', dependencies: { '@nathapp/nax-agent': '0.94.5' } };
const goodBundle = '#!/usr/bin/env bun\nimport { x } from "@nathapp/nax-agent";\n';

test('a tarball of the bundle, the manifest and the README passes', () => {
  expect(packProblems(goodFiles, goodManifest, goodBundle)).toEqual([]);
});

test('a source file or anything outside dist in the tarball is a problem', () => {
  expect(packProblems([...goodFiles, 'src/main.ts'], goodManifest, goodBundle)).toEqual(['unexpected file in the tarball: src/main.ts']);
});

test('a workspace dependency in the packed manifest is a problem: npm cannot install it', () => {
  const manifest = { ...goodManifest, dependencies: { '@nathapp/fleet-protocol': 'workspace:*' } };
  expect(packProblems(goodFiles, manifest, goodBundle)).toEqual(['dependency @nathapp/fleet-protocol is workspace:*']);
});

test('a bundle that still imports the private fleet-protocol is a problem', () => {
  const bundle = `${goodBundle}import { y } from "@nathapp/fleet-protocol";\n`;
  expect(packProblems(goodFiles, goodManifest, bundle)).toEqual(['dist/main.js imports @nathapp/fleet-protocol']);
});

test('a bundle without the bun shebang is a problem: the bin would not run', () => {
  expect(packProblems(goodFiles, goodManifest, 'import "x";\n')).toEqual(['dist/main.js has no #!/usr/bin/env bun line']);
});

test('a tarball without the bundle is a problem', () => {
  expect(packProblems(['package.json'], goodManifest, goodBundle)).toEqual(['dist/main.js is missing from the tarball']);
});
