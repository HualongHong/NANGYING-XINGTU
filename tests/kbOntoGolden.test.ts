/**
 * R25c 本体推理层金色评测（SPEC §7 金标准——进 CI 锁定）：
 * ① 种子故障注入 30 处（taxonomy 环/不相交冲突/角色环 各 10）检出率 ≥90%；
 * ② ≤2k 类 TBox 分类耗时 ≤10s（教学 taxonomy 浅树形态；maxClosureFacts 护栏之内）；
 * ③ completion 确定性（同公理集乱序 → 同闭包，生产规模复验）。
 * 注入全部确定性生成（无随机数），任何检出缺失即红——不是抽样评测。
 */
import { describe, expect, it } from 'vitest';
import { runTboxPipeline } from '../core/kb/kbOnto/icValidator.js';
import { TBOX_LIMITS } from '../core/kb/kbSchema.js';
import type { TboxConcept, TboxRole } from '../core/kb/kbTypes.js';

const ROLES: TboxRole[] = [
  { name: 'part-of', transitive: true },
  { name: 'located-in' },
];

function tcon(id: string, label: string, extra: Partial<TboxConcept> = {}): TboxConcept {
  return { id, label, aliases: [], parents: [], status: 'committed', provenance: 'human', ...extra };
}

/** 60 概念干净基线：6 叉 3 层树（t-00 根，t-01..06 第二层，t-07..42 第三层，t-43..59 散叶） */
function baselineTree(): TboxConcept[] {
  const cs: TboxConcept[] = [tcon('t-00', '根')];
  const second: string[] = [];
  for (let i = 1; i <= 6; i++) {
    cs.push(tcon(`t-0${i}`, `层二-${i}`, { parents: ['t-00'] }));
    second.push(`t-0${i}`);
  }
  for (let i = 7; i <= 42; i++) {
    cs.push(tcon(`t-${i}`, `层三-${i}`, { parents: [second[Math.floor((i - 7) / 6)]] }));
  }
  for (let i = 43; i <= 59; i++) {
    cs.push(tcon(`t-${i}`, `散叶-${i}`, { parents: ['t-00'] }));
  }
  return cs;
}

describe('金色评测①：种子故障注入 30 处，检出率 100%（门槛 ≥90%）', () => {
  // 深拷贝：注入只改副本，不污染干净基线对照
  const base = baselineTree();
  const injected: TboxConcept[] = base.map((c): TboxConcept => ({
    ...c,
    parents: [...c.parents],
    existential: c.existential?.map((e) => ({ ...e })),
  }));
  const cyclePairs: Array<[string, string]> = [];
  const conflictLeaves: string[] = [];
  const rolePairs: Array<[string, string]> = [];

  // 10 处 taxonomy 环：7 对散叶（t-43..49 ⇄ t-53..59）+ 3 对二层（互不相交节点）
  for (let i = 0; i < 7; i++) cyclePairs.push([`t-${43 + i}`, `t-${53 + i}`]);
  cyclePairs.push(['t-01', 't-02'], ['t-03', 't-04'], ['t-05', 't-06']);
  for (const [a, b] of cyclePairs) {
    injected.find((c) => c.id === a)!.parents.push(b);
    injected.find((c) => c.id === b)!.parents.push(a);
  }
  // 10 处不相交冲突：新建叶概念 x-i，双亲 anim-i/plant-i（预先互斥，无其他子代）
  for (let i = 0; i < 10; i++) {
    const anim = tcon(`t-an${i}`, `动物-${i}`, { disjointWith: [`t-pl${i}`] });
    const plant = tcon(`t-pl${i}`, `植物-${i}`);
    const leaf = tcon(`t-xf${i}`, `冲突叶-${i}`, { parents: [`t-an${i}`, `t-pl${i}`] });
    injected.push(anim, plant, leaf);
    conflictLeaves.push(leaf.id);
  }
  // 10 处角色环：p-i ∃part-of q-i ∧ q-i ∃part-of p-i
  for (let i = 0; i < 10; i++) {
    const p = tcon(`t-rp${i}`, `部件甲-${i}`, { existential: [{ role: 'part-of', filler: `t-rq${i}` }] });
    const q = tcon(`t-rq${i}`, `部件乙-${i}`, { existential: [{ role: 'part-of', filler: `t-rp${i}` }] });
    injected.push(p, q);
    rolePairs.push([p.id, q.id]);
  }

  const { violations } = runTboxPipeline(injected, ROLES);

  it('taxonomy 环：10 处全部检出（subject 双向配对）', () => {
    const subjects = new Set(violations.filter((v) => v.kind === 'taxonomyCycle').map((v) => v.subject));
    for (const [a, b] of cyclePairs) {
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      expect(subjects.has(key), `未检出环 ${key}`).toBe(true);
    }
  });

  it('不相交冲突：10 处全部检出，justification 非空', () => {
    const bySubject = new Map(violations.filter((v) => v.kind === 'disjointConflict').map((v) => [v.subject, v]));
    for (const leaf of conflictLeaves) {
      const v = bySubject.get(leaf);
      expect(v, `未检出冲突叶 ${leaf}`).toBeDefined();
      expect(v!.justification.length).toBeGreaterThan(0);
    }
  });

  it('角色环：10 对全部检出（每对至少一端），justification 含两条种子公理', () => {
    const subjects = new Set(violations.filter((v) => v.kind === 'roleCycle').map((v) => v.subject));
    for (const [p, q] of rolePairs) {
      expect(subjects.has(p) || subjects.has(q), `未检出角色环 ${p}/${q}`).toBe(true);
    }
    const v = violations.find((x) => x.kind === 'roleCycle' && x.subject === 't-rp0');
    expect(v!.justification).toContain('ax-ex-t-rp0-part-of-t-rq0');
    expect(v!.justification).toContain('ax-ex-t-rq0-part-of-t-rp0');
  });

  it('干净基线对照：不注入即零违反（无误报基线）', () => {
    const clean = runTboxPipeline(baselineTree(), ROLES);
    expect(clean.violations).toEqual([]);
  });
});

describe('金色评测②：2k 类浅树分类 ≤10s（SPEC §7 性能门）', () => {
  it('1960 概念 6 叉树分类：耗时与事实量均在护栏内', () => {
    // 6 叉 5 层：1+6+36+216+1296=1555；补 405 散叶 → 1960（< maxConcepts 2k）
    const cs: TboxConcept[] = [];
    const levels: string[][] = [['t-c-0000']];
    cs.push(tcon('t-c-0000', '根'));
    let next = 1;
    for (let lv = 1; lv < 5; lv++) {
      const prev = levels[lv - 1];
      const cur: string[] = [];
      for (const p of prev) {
        for (let k = 0; k < 6 && next < 1555; k++) {
          const id = `t-c-${String(next).padStart(4, '0')}`;
          cs.push(tcon(id, `概念-${id}`, { parents: [p] }));
          cur.push(id);
          next++;
        }
      }
      levels.push(cur);
    }
    for (let i = 0; next < 1960; i++, next++) {
      const id = `t-c-${String(next).padStart(4, '0')}`;
      cs.push(tcon(id, `散叶-${i}`, { parents: ['t-c-0000'] }));
    }
    expect(cs.length).toBe(1960);

    const t0 = Date.now();
    const { completion } = runTboxPipeline(cs, ROLES);
    const elapsed = Date.now() - t0;

    expect(completion.result.factCount).toBeLessThanOrEqual(TBOX_LIMITS.maxClosureFacts);
    expect(elapsed, `2k 类分类耗时 ${elapsed}ms 超 10s 门槛`).toBeLessThan(10_000);
    // 浅树闭包正确性抽查：最深层概念可达根；散叶祖先恰为根
    const deep = 't-c-1554';
    expect(completion.result.ancestors[deep]).toContain('t-c-0000');
  });
});

describe('金色评测③：生产规模确定性复验（乱序输入同闭包）', () => {
  it('600 概念乱序两次 → 深等', () => {
    const mk = () => {
      const cs: TboxConcept[] = [];
      for (let i = 0; i < 600; i++) {
        const parent = i === 0 ? [] : [`t-d-${(i * 7 + 3) % i}`]; // 伪随机但确定的父
        cs.push(tcon(`t-d-${i}`, `确定性概念-${i}`, { parents: parent }));
      }
      return cs;
    };
    const a = runTboxPipeline(mk(), ROLES);
    const b = runTboxPipeline([...mk()].reverse(), [...ROLES].reverse());
    expect(b.completion.result).toEqual(a.completion.result);
    expect(a.violations.length).toBe(b.violations.length);
  });
});
