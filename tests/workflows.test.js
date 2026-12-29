// Runs the shell steps of the shared workflows with stand-ins for docker, trivy and curl.
// Run with: node --test tests/*.test.js
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = path.join(__dirname, '..', '.github', 'workflows');
const read = (file) => fs.readFileSync(path.join(dir, file), 'utf-8');
const SHA = 'a'.repeat(40);
const IMAGE = 'ghcr.io/owner/app';

/** The script of a step, found by its name. */
function script(file, name) {
  const lines = read(file).split('\n');
  const start = lines.findIndex(line => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `no step "${name}" in ${file}`);
  const run = lines.findIndex((line, i) => i > start && line.trim() === 'run: |');
  const indent = lines[run].indexOf('run:') + 2;
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cicd-'));
  // Each stand-in writes down how it was called
  for (const command of ['docker', 'trivy', 'curl']) {
    fs.writeFileSync(path.join(tmp, command), `#!/bin/bash
printf '%s' "${command}" >> "$TMP_DIR/calls"; printf ' %s' "$@" >> "$TMP_DIR/calls"; echo >> "$TMP_DIR/calls"
[ "${command}" = curl ] && while [ $# -gt 0 ]; do [ "$1" = -d ] && printf '%s' "$2" > "$TMP_DIR/payload"; shift; done
[ "${command}" != "\${FAIL:-}" ]
`, { mode: 0o755 });
  }
});

/** Run a step as GitHub does. @returns {number} the exit code */
function run(file, name, env = {}, cwd = tmp) {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(file, name)], {
    cwd, encoding: 'utf-8',
    env: { PATH: `${tmp}:${process.env.PATH}`, HOME: tmp, TMP_DIR: tmp, GITHUB_OUTPUT: path.join(tmp, 'output'), ...env },
  });
  return result.status;
}
const calls = () => fs.readFileSync(path.join(tmp, 'calls'), 'utf-8').trim().split('\n');

const image = { IMAGE_NAME: IMAGE, DEPLOY_COMMIT: SHA, DOCKERFILE: './Dockerfile', DOCKER_CONFIG: '/config' };

test('an image is only tagged latest after it passed the scan', () => {
  assert.equal(run('cd.yml', 'Build image (native ARM64)', image), 0);
  assert.equal(run('cd.yml', 'Scan image with Trivy', image), 0);
  assert.ok(calls().every(call => !call.includes(':latest')), calls().join('\n'));
  assert.ok(calls().at(-1).endsWith(`${IMAGE}:${SHA}`));
  assert.equal(run('cd.yml', 'Tag the scanned image as latest', image), 0);
  assert.equal(calls().at(-1), `docker tag ${IMAGE}:${SHA} ${IMAGE}:latest`);

  const steps = [...read('cd.yml').matchAll(/- name: (.*)/g)].map(m => m[1]);
  const order = ['Build image (native ARM64)', 'Scan image with Trivy', 'Tag the scanned image as latest', 'Push image to GHCR', 'Deploy with docker compose'];
  assert.deepEqual(steps.filter(step => order.includes(step)), order);
});

test('a failed scan stops the deploy', () => {
  assert.notEqual(run('cd.yml', 'Scan image with Trivy', { ...image, FAIL: 'trivy' }), 0);
});

test('only the requested commit is built', () => {
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf-8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'fix: "quotes" & $(more)\n\nBody');
  const head = git('rev-parse', 'HEAD');
  assert.equal(run('cd.yml', 'Check the commit', { DEPLOY_COMMIT: head }), 0);
  assert.equal(fs.readFileSync(path.join(tmp, 'output'), 'utf-8'), 'message=fix: "quotes" & $(more)\n');
  for (const commit of [SHA, 'main', head.slice(0, 7), '']) assert.notEqual(run('cd.yml', 'Check the commit', { DEPLOY_COMMIT: commit }), 0, commit);
});

test('the requested commit reaches every step and the message', () => {
  const cd = read('cd.yml');
  for (const line of [
    'DEPLOY_COMMIT: ${{ inputs.commit_sha || github.sha }}',
    'ref: ${{ inputs.commit_sha }}',
    'SHA: ${{ inputs.commit_sha || github.sha }}',
    'commit_message: ${{ steps.commit.outputs.message }}',
    'COMMIT_MSG: ${{ needs.build-and-deploy.outputs.commit_message }}',
  ]) assert.ok(cd.includes(` ${line}`), line);
});

test('no installer runs after the registry login', () => {
  const cd = read('cd.yml');
  assert.ok(cd.indexOf('brew install') < cd.indexOf('- name: Set up Docker'));
  assert.equal(cd.split('brew install').length, 2);
});

/** The payload of a notification. */
function notify(env) {
  const status = run('cd.yml', 'Send deploy notification', {
    WEBHOOK_URL: 'https://example.com/hook', FORMAT: 'discord', APP_NAME: 'app', SHA, ACTOR: 'someone', REPO: 'owner/app',
    RUN_URL: 'https://example.com/run', DEPLOY_RESULT: 'success', COMMIT_MSG: 'fix: a "thing" & <more>', ...env,
  });
  assert.equal(status, 0);
  return JSON.parse(fs.readFileSync(path.join(tmp, 'payload'), 'utf-8'));
}

test('Discord shows the commit message, with real line breaks', () => {
  const [embed] = notify().embeds;
  assert.equal(embed.title, 'Deployed: app');
  assert.equal(embed.description, `**fix: a "thing" & <more>**\n\nCommit: [\`aaaaaaa\`](https://github.com/owner/app/commit/${SHA})\nBy: someone\n[View run](https://example.com/run)`);
});

test('Slack shows the commit message, escaped, with real line breaks', () => {
  const { text, blocks } = notify({ FORMAT: 'slack', DEPLOY_RESULT: 'failure' });
  assert.equal(text, ':x: Deploy failed *app* (`aaaaaaa`): fix: a "thing" &amp; &lt;more&gt;');
  assert.equal(blocks[0].text.text, `:x: *Deploy failed: app*\n>fix: a "thing" &amp; &lt;more&gt;\n\nCommit: <https://github.com/owner/app/commit/${SHA}|\`aaaaaaa\`> by someone\n<https://example.com/run|View run>`);
});

test('Teams shows the commit message', () => {
  const [{ content }] = notify({ FORMAT: 'teams' }).attachments;
  assert.equal(content.body[1].text, 'fix: a "thing" & <more>');
});

test('a deploy that stopped before the checkout is still reported', () => {
  assert.match(notify({ COMMIT_MSG: '', DEPLOY_RESULT: 'failure' }).embeds[0].description, /^\*\*Deploy\*\*\n/);
});

for (const file of fs.readdirSync(dir)) {
  test(`${file} pins its actions, and leaves no token behind for later steps`, () => {
    const uses = [...read(file).matchAll(/uses: (.*)/g)].map(m => m[1]);
    for (const action of uses) assert.match(action, /^\S+@[0-9a-f]{40} # v\d/);
    const count = (text) => read(file).split(text).length - 1;
    assert.equal(count('persist-credentials: false'), count('uses: actions/checkout@'));
    assert.match(read(file), /^permissions:/m);
  });
}
