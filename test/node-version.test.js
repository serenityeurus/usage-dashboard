// Guards the Node runtime pin: engines, the Dockerfile base image and the README
// must all name the same major version, and the Node running the tests must
// satisfy engines.node. Same pattern as agent-kanban test/node-version.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const RequiredMajor = 26;
const read = (relativePath) => fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');

test('package.json engines.node requires the pinned major', () => {
  const { engines } = JSON.parse(read('package.json'));
  assert.equal(engines.node, `>=${RequiredMajor}`);
});

test('the running Node satisfies engines.node', () => {
  assert.ok(Number(process.versions.node.split('.')[0]) >= RequiredMajor, `Node ${process.version} is older than ${RequiredMajor}`);
});

test('every Dockerfile base image is node:<major>-alpine', () => {
  const baseImages = [...read('Dockerfile').matchAll(/^FROM\s+(\S+)/gim)].map((match) => match[1]);
  assert.ok(baseImages.length > 0, 'no FROM line found');
  for (const image of baseImages) assert.equal(image, `node:${RequiredMajor}-alpine`);
});

test('README names the pinned Node major and no older one', () => {
  const readme = read('README.md');
  assert.match(readme, new RegExp(`Stack: Node ${RequiredMajor}\\b`));
  assert.doesNotMatch(readme, /Node (?:2[0-5]|1\d)\b(?! \d)|node:2[0-5]-/);
});
