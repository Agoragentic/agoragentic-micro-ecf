import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doctorProject, indexSources } from '../src/core.mjs';

test('a directory selection stays project-relative through build and export', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ecf-subtree-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/micro-ecf.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project, encoding: 'utf8', timeout: 15000,
  });
  const folder = path.join(project, '.micro-ecf');
  fs.mkdirSync(folder);
  fs.copyFileSync(new URL('../policy.example.json', import.meta.url), path.join(folder, 'policy.json'));
  fs.mkdirSync(path.join(project, 'docs'));
  const selected = path.join(project, 'docs', 'guide.md');
  const other = path.join(project, 'guide.md');
  fs.writeFileSync(selected, 'Selected');
  fs.writeFileSync(other, 'Unrelated');
  for (const args of [['index', './docs'], ['build-packet'], ['export', '--agent-os']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
  }
  const map = JSON.parse(fs.readFileSync(path.join(folder, 'source-map.json'), 'utf8'));
  assert.deepEqual(map.sources.map(row => row.path), ['docs/guide.md']);
  fs.writeFileSync(other, 'Selected');
  fs.writeFileSync(selected, 'Changed');
  assert.notEqual(run('export', '--agent-os').status, 0);
  assert.notEqual(run('build-packet').status, 0);
  assert.notEqual(run('index', '..').status, 0);
});

test('doctor and export identify edited, moved and out-of-date packet inputs', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'source-history-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const artifact = name => path.join(project, '.micro-ecf', name + '.json');
  const cli = fileURLToPath(new URL('../bin/micro-ecf.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project, encoding: 'utf8', timeout: 15000,
  });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const check = () => doctorProject({ targetDir: project }).checks.find(c => c.name === 'source_freshness');
  fs.mkdirSync(path.dirname(artifact('policy')));
  fs.copyFileSync(new URL('../policy.example.json', import.meta.url), artifact('policy'));
  const first = path.join(project, 'agent.md');
  const second = path.join(project, 'README.md');
  fs.writeFileSync(first, 'export const value = 1');
  fs.writeFileSync(second, 'A local source');
  ok('index', '.');
  ok('build-packet');
  ok('export', '--agent-os');
  const original = fs.readFileSync(artifact('harness-export'), 'utf8');
  assert.equal(check().status, 'fresh');
  assert.equal(check().checked, 2);
  fs.appendFileSync(first, '2');
  fs.renameSync(second, path.join(project, 'notes.md'));
  assert.equal(check().status, 'stale');
  assert.deepEqual(check().changed, ['agent.md']);
  assert.deepEqual(check().missing, ['README.md']);
  assert.notEqual(run('build-packet').status, 0);
  assert.notEqual(run('export', '--agent-os').status, 0);
  assert.equal(fs.readFileSync(artifact('harness-export'), 'utf8'), original);
  ok('index', '.');
  assert.notEqual(run('export', '--agent-os').status, 0);
  ok('build-packet');
  ok('export', '--agent-os');
  assert.equal(check().status, 'fresh');
  const map = JSON.parse(fs.readFileSync(artifact('source-map')));
  map.sources[0].path = '../outside.md';
  fs.writeFileSync(artifact('source-map'), JSON.stringify(map));
  assert.equal(check().status, 'unknown');
  assert.notEqual(run('export', '--agent-os').status, 0);
});

test('policy alone, empty index and stale MCP input cannot export context', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-history-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const root = path.join(project, '.micro-ecf');
  const cli = fileURLToPath(new URL('../bin/micro-ecf.mjs', import.meta.url));
  const run = (args, input) => spawnSync(process.execPath, [cli,...args], {cwd:project,input,encoding:'utf8',timeout:30000});
  const mcp = (name, arguments_ = {}) => {
    const result = run(['serve-mcp','--root',root,'--dir',project], JSON.stringify({
      jsonrpc:'2.0', id:1, method:'tools/call',params:{name:'micro_ecf.'+name,arguments:arguments_},
    })+'\n');
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  fs.mkdirSync(root);
  fs.copyFileSync(new URL('../policy.example.json',import.meta.url),path.join(root,'policy.json'));
  assert.equal(run(['export','--agent-os']).status,1);
  assert.equal(run(['index','.']).status,0);
  assert.equal(run(['build-packet']).status,1);
  assert.match(JSON.stringify(mcp('build_packet')), /empty_index/);
  const doc = path.join(project,'guide.md');
  fs.writeFileSync(doc,'First');
  assert.equal(run(['index','.']).status,0);
  assert.ok(mcp('build_packet').result);
  assert.ok(mcp('export_agent_os_harness').result);
  fs.writeFileSync(doc,'Second');
  assert.match(JSON.stringify(mcp('export_agent_os_harness')), /indexed_sources_changed/);
  const sourceMap = JSON.parse(fs.readFileSync(path.join(root, 'source-map.json')));
  assert.match(JSON.stringify(mcp('search_context', { query: 'Second' })), /Context is not fresh/);
  assert.match(JSON.stringify(mcp('get_source', { source_id: sourceMap.sources[0].id })), /Context is not fresh/);
});

function packetProject(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-build-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = name => path.join(project, '.micro-ecf', name + '.json');
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const store = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('../bin/micro-ecf.mjs', import.meta.url));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli,...args], { cwd: project, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  fs.mkdirSync(path.dirname(file('policy')));
  fs.copyFileSync(new URL('../policy.example.json',import.meta.url),file('policy'));
  fs.writeFileSync(path.join(project,'a.md'), 'One');
  fs.writeFileSync(path.join(project,'b.md'), 'Two');
  run('index', '.');
  run('build-packet');
  return { project, run, read, store, file };
}

test('re-index and rebuild write only affected artifacts while checking all sources', t => {
  const { project, run, file, read } = packetProject(t);
  const names = ['source-map','context-packet','policy-summary','deployment-preview'];
  const mark = () => {
    for (const n of names) fs.utimesSync(file(n), 1000000000, 1000000000);
  };
  const changed = () => names.filter(n => fs.statSync(file(n)).mtimeMs !== 1000000000000);
  const original = read('source-map');
  mark();
  run('index', '.');
  run('build-packet');
  assert.deepEqual(changed(), []);
  fs.writeFileSync(path.join(project, 'b.md'), 'Updated');
  run('index', '.');
  run('build-packet');
  assert.deepEqual(changed(), ['source-map','context-packet']);
  assert.deepEqual(read('source-map').sources[0], original.sources[0]);
  assert.notEqual(read('source-map').sources[1].hash, original.sources[1].hash);
  mark();
  fs.writeFileSync(file('deployment-preview'), '{');
  run('build-packet');
  assert.deepEqual(changed(), ['deployment-preview']);
  assert.equal(read('deployment-preview').target.runtime_lane, 'preview');
});

test('a policy edit invalidates the old context even when source hashes match', t => {
  const { project, run, read, store } = packetProject(t);
  const check = () => doctorProject({ targetDir: project }).checks.find(c => c.name === 'source_freshness');
  const policy = read('policy');
  policy.agent_manifest.primary_goal = 'Review the weekly report';
  store('policy', policy);
  assert.equal(check().reason, 'packet_out_of_date');
  run('build-packet');
  assert.equal(check().status, 'fresh');
  assert.equal(read('context-packet').agent.primary_goal, policy.agent_manifest.primary_goal);
  const packet = read('context-packet');
  packet.allowed_context = ['obsolete'];
  store('context-packet', packet);
  assert.equal(check().reason, 'packet_out_of_date');
  run('build-packet');
  assert.equal(check().status, 'fresh');
});

test('index limits match freshness checks and leave the previous map intact on failure', t => {
  const { project, file, run } = packetProject(t);
  const cli = fileURLToPath(new URL('../bin/micro-ecf.mjs', import.meta.url));
  run('index', '.', '--max-files', '500', '--max-file-bytes', '2097152');
  const saved = fs.readFileSync(file('source-map'), 'utf8');
  for (const [option, value] of [['max-files','501'], ['max-files','0'], ['max-files','1.5'],
      ['max-file-bytes','2097153'], ['max-file-bytes','bogus']]) {
    const r = spawnSync(process.execPath, [cli, 'index', '.', '--' + option, value],
      { cwd: project, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 1, option + ' ' + value);
    assert.match(r.stderr, new RegExp(option));
    assert.equal(fs.readFileSync(file('source-map'), 'utf8'), saved);
  }
});

test('a malformed prior map can be re-indexed without reusing its contents', t => {
  const { run, read, file, store } = packetProject(t);
  const original = read('source-map');
  const map = read('source-map');
  map.sources[0].summary = 'Obsolete';
  map.sources[1].provenance.indexed_at = 'invalid';
  store('source-map', map);
  run('index', '.');
  const checked = read('source-map');
  assert.equal(checked.sources[0].summary, original.sources[0].summary);
  assert.ok(Number.isFinite(Date.parse(checked.sources[1].provenance.indexed_at)));
  fs.writeFileSync(file('source-map'), '{');
  run('index', '.');
  run('build-packet');
  assert.deepEqual(read('source-map').sources.map(s => s.hash), original.sources.map(s => s.hash));
});

test('combined freshness limit stops the scan before reading the excess file', t => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-sizes-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  // Simulate file sizes only, keeping the fixture tiny. The seventeenth
  // source exceeds the combined limit even though each file fits.
  const add = i => fs.writeFileSync(path.join(project, i + '.md'), 'Small fixture');
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...args) => {
    const meta = stat(p, ...args);
    if (typeof p === 'string' && path.dirname(p) === project && p.endsWith('.md')) meta.size = 2097152;
    return meta;
  });
  for (let i = 0; i < 16; i++) add(i);
  assert.equal(indexSources(project, {maxFileBytes:2097152}).sources.length, 16);
  add(16);
  assert.throws(() => indexSources(project, {maxFileBytes:2097152}), /32 MiB total/);
});
