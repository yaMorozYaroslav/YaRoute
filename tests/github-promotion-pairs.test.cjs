const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GithubWriteConnector } = require('../dist/connectors/github-writes');

const sha = 'a'.repeat(40);
function promote(source, destination, paths = ['src/example.ts']) {
  const connector = new GithubWriteConnector({}, {});
  let reached = false;
  connector.call = async () => { reached = true; throw new Error('PREFLIGHT_REACHED'); };
  return { promise: connector.stageTesterFromDev('owner', 'source', 'destination',
    source, destination, 'main', sha, sha, 'nyx/test-promotion', paths),
    reached: () => reached };
}
test('supported project pairs reach owner-scoped preflight', async () => {
  for (const name of ['YaRoute','MyWeb','IdeaClient','IdeaServer','FloraClient','FloraServer']) {
    const p = promote('dev-owner/'+name+'-Dev', 'release-owner/'+name);
    await assert.rejects(p.promise, /PREFLIGHT_REACHED/);
    assert.equal(p.reached(), true);
  }
});
test('unmatched projects and same-owner pairs fail before API access', async () => {
  for (const [source,destination] of [
    ['dev-owner/MyWeb-Dev','release-owner/IdeaClient'],
    ['dev-owner/Other-Dev','release-owner/Other'],
    ['dev-owner/MyWeb-Dev','dev-owner/MyWeb'],
  ]) {
    const p = promote(source,destination);
    await assert.rejects(p.promise, /GITHUB_TESTER_REPOSITORY_PAIR_INVALID/);
    assert.equal(p.reached(), false);
  }
});
test('workflow files remain blocked before provider access', async () => {
  const p = promote('dev-owner/MyWeb-Dev','release-owner/MyWeb',['.github/workflows/test.yml']);
  await assert.rejects(p.promise, /GITHUB_INFRASTRUCTURE_WRITE_FORBIDDEN/);
  assert.equal(p.reached(), false);
});
