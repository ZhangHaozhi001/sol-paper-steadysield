// Multi-window stress: run candidate parameter sets on prefix windows of the
// dev dataset (first 6h / 12h / 18h / 24h; creates stay intact, unlike
// mid-window slices which the engine port cannot bootstrap) at 1x and 2x fees.
//   node tools/stress.ts <kit dir>
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import { loadDataset, makeHello, phaseSeed, simulate, type Dataset } from './sim.ts';

const kit = process.argv[2];
if (kit === undefined) { console.error('usage: node tools/stress.ts <kit dir>'); process.exit(2); }
const ds = loadDataset(kit);
const first = ds.batches[0]!.slot;
const last = ds.batches[ds.batches.length - 1]!.slot;
const span = last - first + 1;
const slices: [string, Dataset][] = [];
for (const [label, frac] of [['6h', 0.25], ['12h', 0.5], ['18h', 0.75], ['24h', 1]] as const) {
  const hi = first + Math.floor(span * frac);
  const batches = ds.batches.filter((b) => b.slot < hi);
  slices.push([label, { sha256: ds.sha256, events: batches.flatMap((b) => b.events), endSlot: hi, batches }]);
}
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(3);
const cands: [string, Partial<Params>][] = [
  ['baseline', {}],
  ['TP.8/stake.2/SL.10', { takeProfit: 0.8, stakeSol: 0.2, stopLoss: 0.10 }],
  ['TP.8/SL.10', { takeProfit: 0.8, stopLoss: 0.10 }],
];
for (const [name, ov] of cands) {
  const p = { ...DEFAULT_PARAMS, ...ov };
  const cells: string[] = [];
  for (const [label, s] of slices) {
    const r1 = simulate(s, hello, createStrategy(p));
    const r2 = simulate(s, hello, createStrategy(p), { feeMultiplier: 2n });
    cells.push(`${label}: ${sol(r1.netPnl)}/${sol(r2.netPnl)} dd${(r1.maxDrawdown * 100).toFixed(1)}% trips${r1.trips.length} coins${r1.mints}`);
  }
  console.log(`${name}\n   ${cells.join('  |  ')}`);
}
