import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hasTerm, isHanCompound, ftsQuery, lexicalCoverage, terms } from '../dist/retrieval/lexical.js';
import { referenceEvidence } from '../dist/retrieval/evidence.js';
import { BgeEncoder } from '../dist/embedding/bge.js';
import { setup, record, publish, mcpEnv, MODEL } from './helpers.mjs';

test('Han compound matching tolerates fused segmented words while blocking cross-boundary false positives', () => {
  assert.equal(isHanCompound('数据'), true);
  assert.equal(isHanCompound('权限控制'), true);
  assert.equal(isHanCompound('数'), false);
  assert.equal(isHanCompound('memory'), false);
  assert.equal(isHanCompound('api_key'), false);

  // ftsQuery stays exact quoted terms (no FTS5 '*' wildcard scan overhead)
  const fq = ftsQuery('共享记忆 写入授权 api_key');
  assert.ok(!fq.includes('*'), `ftsQuery must not emit wildcard scans: ${fq}`);

  // Prove the document word is genuinely fused by Intl.Segmenter('zh') so exact words.has() fails
  const fusedDoc = '工业排放二氧化碳浓度监测方案';
  const fusedWords = new Set(terms(fusedDoc));
  assert.equal(fusedWords.has('氧化'), false, 'test precondition: 氧化 must not be an exact standalone token');
  assert.equal(hasTerm(fusedWords, '氧化'), true);
  assert.equal(lexicalCoverage('氧化 监测', fusedDoc), 1);
  assert.equal(referenceEvidence('氧化 监测')(fusedDoc).subjectCoverage, 1);

  // Cross-word-boundary false positives MUST be rejected (blind-review regression cases)
  assert.equal(lexicalCoverage('接口 权限', '直接口头授权限制了本次访问'), 0);
  assert.equal(lexicalCoverage('发布 系统', '开发布局需要联系统计部门'), 0);
  assert.equal(lexicalCoverage('安全', '治安全面升级'), 0);
  assert.equal(referenceEvidence('接口 权限')('直接口头授权限制了本次访问').subjectCoverage, 0);

  // Single Han char and ASCII tokens stay exact-term only
  assert.equal(lexicalCoverage('数', '数据库'), 0);
  assert.equal(lexicalCoverage('api', 'apikey'), 0);
});

test('BgeEncoder chunk LRU cache reuses vectors, isolates copies, and preserves exact WordPiece overlap offsets', async () => {
  const encoder = new BgeEncoder({ model_dir: MODEL, dtype: 'fp32', threads: 2 });
  let encodeCalls = 0;
  const origEncode = encoder.encode.bind(encoder);
  encoder.encode = async (text, tokenCount) => {
    encodeCalls++;
    return origEncode(text, tokenCount);
  };
  const title = '重复修订缓存测试';
  const content = 'prefix '.repeat(30) + 'information system windows software computer internet management development application '.repeat(50) + 'end';

  const first = await encoder.chunks(title, content);
  assert.ok(first.length >= 2, 'multi-chunk content should split across chunk boundaries');
  const firstCalls = encodeCalls;
  assert.equal(firstCalls, first.length);

  // Mutate returned copy and verify cache isolation
  const origVal = first[0].vector[0];
  first[0].vector[0] = 999;

  const second = await encoder.chunks(title, content);
  assert.equal(encodeCalls, firstCalls, 'second call should hit chunkCache without invoking encode()');
  assert.equal(second[0].vector[0], origVal);
  assert.notEqual(second[0].vector, first[0].vector);
  assert.deepEqual(
    second.map(c => [c.start, c.end, c.tokens]),
    first.map(c => [c.start, c.end, c.tokens])
  );
});

test('short Chinese compound recall matches fused compound words in focused view without lexical_weak degradation', async () => {
  const { service: s, project } = await setup();
  try {
    const saved = await publish(s, record(project, {
      title: '本地数据库与操作系统协同策略',
      content: '本地数据库在操作系统休眠恢复后会校验事务日志并保持一致。'
    }));
    const res = await s.recall({ query: '数据 系统 协同', mode: 'focused', view: 'evidence' });
    assert.ok(res.items.length >= 1);
    assert.equal(res.items[0].id, saved.memory_id);
    assert.ok(!res.items[0].recall_reason.includes('lexical_weak'), `expected strong match, got ${JSON.stringify(res.items[0].recall_reason)}`);
  } finally {
    s.close();
  }
});

test('MCP server attaches concise actionable error.hint for reachable high-frequency errors', async () => {
  const { service: s, root, config, project } = await setup();
  s.close();
  const cfgPath = root + '/hints.config.json';
  await writeFile(cfgPath, JSON.stringify(config));
  const client = new Client({ name: 'hint-tester', version: 'test' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/mcp/server.js')],
    env: mcpEnv(cfgPath),
    stderr: 'pipe'
  }));
  const expectErr = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `expected error for ${name}`);
    const parsed = JSON.parse(res.content[0].text);
    assert.ok(parsed.error && parsed.error.code);
    return parsed.error;
  };
  try {
    // 1. Mixed cursor + query (reaches outer recallSchema superRefine ZodError)
    const eCursor = await expectErr('memory_recall', { query: 'test', cursor: 'am5_fake' });
    assert.equal(eCursor.code, 'INVALID_INPUT');
    assert.match(eCursor.hint, /\{cursor\} alone/i);

    // 2. exact_only with natural language query (reaches MemoryError)
    const eExact = await expectErr('memory_recall', { query: '共享记忆写入授权', exact_only: true });
    assert.equal(eExact.code, 'EXACT_IDENTIFIER_REQUIRED');
    assert.match(eExact.hint, /exact_only/i);

    // 3. Invalid source date (reaches MemoryError SOURCE_DATE_INVALID)
    const badDateRec = record(project);
    badDateRec.sources = [{ ...badDateRec.sources[0], checked_at: '2099-01-01T00:00:00.000Z' }];
    const eDate = await expectErr('memory_propose', { request_id: randomUUID(), record: badDateRec });
    assert.equal(eDate.code, 'SOURCE_DATE_INVALID');
    assert.match(eDate.hint, /ISO-8601/i);
  } finally {
    await client.close();
  }
});
