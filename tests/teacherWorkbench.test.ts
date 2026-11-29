import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAdapter } from '../adapters/core/local.adapter.js';
import { writeApiKey } from '../adapters/core/configStore.js';
import { resetRedactCache } from '../adapters/core/redact.js';
import type { WorkbenchReport } from '../adapters/core/workbench.js';

let tmp: string;
let savedConfigDir: string | undefined;
let savedTrace: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'workbench-'));
  savedConfigDir = process.env.NANGYING_CONFIG_DIR;
  process.env.NANGYING_CONFIG_DIR = join(tmp, 'cfg');
  savedTrace = process.env.NANGYING_TRACE;
  process.env.NANGYING_TRACE = '1';
  resetRedactCache();
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.NANGYING_CONFIG_DIR;
  else process.env.NANGYING_CONFIG_DIR = savedConfigDir;
  if (savedTrace === undefined) delete process.env.NANGYING_TRACE;
  else process.env.NANGYING_TRACE = savedTrace;
  resetRedactCache();
  rmSync(tmp, { recursive: true, force: true });
});

type WbResult = { level: string; data: { report: WorkbenchReport; writtenHtml?: string }; degradationNote?: string };

describe('teacher_workbench 教师工作台', () => {
  it('json 模式：报告结构齐备（引擎/配置/作业/轨迹/知识库/反馈）', async () => {
    const adapter = new LocalAdapter();
    await adapter.invokeSkill('describe_capabilities', { inputs: {} }); // 产生一条轨迹
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: {} })) as unknown as WbResult;
    expect(r.level).toBe('full');
    const { report } = r.data;
    expect(report.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(report.host.node).toBe(process.version);
    expect(report.engines.length).toBeGreaterThanOrEqual(2);
    expect(['builtin', 'optional-not-installed', 'not-provided']).toContain(report.engines[0].status);
    expect(report.traces.total).toBeGreaterThanOrEqual(1);
    expect(report.traces.bySkill.some((s) => s.skill === 'describe_capabilities')).toBe(true);
    expect(report.traces.successRate).toBeGreaterThan(0);
    expect(Array.isArray(report.knowledgeBases)).toBe(true);
    expect(report.feedback.total).toBe(0);
    expect(report.jobs.running).toBe(0);
  });

  it('配置脱敏：密钥名可见、密钥值绝不出现在报告中', async () => {
    writeApiKey('sk-workbench-secret-999999', 'mineruApiKey');
    resetRedactCache();
    const adapter = new LocalAdapter();
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: {} })) as unknown as WbResult;
    expect(r.data.report.settings.secretNames).toContain('mineruApiKey');
    expect(JSON.stringify(r.data.report)).not.toContain('sk-workbench-secret-999999');
  });

  it('html 模式：默认落 configDir/workbench.html，单文件含关键区块', async () => {
    const adapter = new LocalAdapter();
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: { format: 'html' } })) as unknown as WbResult;
    expect(r.level).toBe('full');
    const html = r.data.writtenHtml!;
    expect(html).toBe(join(tmp, 'cfg', 'workbench.html'));
    const content = readFileSync(html, 'utf8');
    expect(content).toContain('教师工作台');
    expect(content).toContain('引擎状态');
    expect(content).toContain('执行统计');
    expect(content).toContain('反馈闭环');
    expect(content).not.toContain('<script'); // 零依赖无脚本
  });

  it('html 显式 outputPath：正常路径写出；禁区路径结构化拒绝', async () => {
    const adapter = new LocalAdapter();
    const ok = (await adapter.invokeSkill('teacher_workbench', {
      inputs: { format: 'html', outputPath: join(tmp, 'out', 'dash.html') },
    })) as unknown as WbResult;
    expect(ok.level).toBe('full');
    expect(existsSync(join(tmp, 'out', 'dash.html'))).toBe(true);

    const bad = (await adapter.invokeSkill('teacher_workbench', {
      inputs: { format: 'html', outputPath: join(tmp, 'cfg', 'kb', 'x.html') },
    })) as unknown as WbResult;
    expect(bad.level).toBe('unavailable');
    expect((bad as unknown as { errorCode: string }).errorCode).toBe('INVALID_INPUT');
  });

  it('format 非法返回 INVALID_INPUT', async () => {
    const adapter = new LocalAdapter();
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: { format: 'pdf' } })) as unknown as WbResult;
    expect(r.level).toBe('unavailable');
  });

  it('days 窗口生效：days=-1 时轨迹统计为零', async () => {
    const adapter = new LocalAdapter();
    await adapter.invokeSkill('describe_capabilities', { inputs: {} });
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: { days: -1 } })) as unknown as WbResult;
    expect(r.data.report.traces.total).toBe(0);
    expect(r.data.report.traces.successRate).toBe(1);
  });

  it('本体复核视图（R25c）：staging 队列与 IC 违反入报（json+html）', async () => {
    const kbDir = join(tmp, 'cfg', 'kb', 'kb-demo');
    mkdirSync(kbDir, { recursive: true });
    writeFileSync(join(kbDir, 'kb.json'), JSON.stringify({
      schemaId: 'nangying-starmap/kb', schemaVersion: '1.0', kbId: 'kb-demo', builtAt: '2026-11-29T00:00:00.000Z',
      concepts: [], evidence: [],
      links: { conceptToEvidence: {}, evidenceToEvidence: [], itemToConcept: [] },
      indexes: { inverted: { terms: {} }, adjacency: {}, vector: null },
      stats: { materials: 0, concepts: 0, evidence: 0, externalRatio: 0, coverageGaps: [] },
      ontology: {
        schemaVersion: '1.0', roles: [],
        concepts: [{ id: 't-1', label: '光合作用', aliases: [], parents: [], status: 'committed', provenance: 'human' }],
        staging: [{ id: 't-stg-1', label: '光反应', aliases: [], parents: ['t-1'], status: 'staging', provenance: 'heuristic' }],
        closure: null,
        icViolations: [{ id: 'ic-1', kind: 'duplicateLabel', subject: 'a|b', detail: '归一化碰撞', justification: [] }],
        conceptMap: {}, stats: { committed: 1, staging: 1, axioms: 1 },
      },
    }));
    const adapter = new LocalAdapter();
    const r = (await adapter.invokeSkill('teacher_workbench', { inputs: {} })) as unknown as WbResult;
    const row = r.data.report.knowledgeBases.find((k) => k.kbId === 'kb-demo')!;
    expect(row.ontology?.committed).toBe(1);
    expect(row.ontology?.staging).toBe(1);
    expect(row.ontology?.icViolations).toBe(1);
    expect(row.ontology?.stagingQueue[0]).toMatchObject({ id: 't-stg-1', label: '光反应', provenance: 'heuristic', parents: ['t-1'] });
    expect(row.ontology?.icList[0]).toMatchObject({ kind: 'duplicateLabel', subject: 'a|b', justificationCount: 0 });

    const h = (await adapter.invokeSkill('teacher_workbench', { inputs: { format: 'html' } })) as unknown as WbResult;
    const html = readFileSync(h.data.writtenHtml!, 'utf8');
    expect(html).toContain('本体复核队列');
    expect(html).toContain('光反应');
    expect(html).toContain('duplicateLabel');
    expect(html).not.toContain('<script');
  });
});
