// find async functions that can race: they read shared state before an await and write it after
// then runs two calls at once with fc.scheduler() to confirm the race
// usage: node task4/race_test.js <file.ts> [numRuns]

const path = require('path');
const { ts, K, has, state, fc, parse, findFunctions, loadFile, getCallable, paramArbs, spread, isBug, show, exit } =
  require('../common/ts_loader');

const file = path.resolve(process.argv[2]);
const numRuns = Number(process.argv[3] || 100);
const print = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const source = parse(file);
const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;

// module level let/var are shared between calls, like this.x fields
const moduleVars = new Set();
for (const s of source.statements) {
  if (ts.isVariableStatement(s) && !(s.declarationList.flags & ts.NodeFlags.Const)) {
    for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) moduleVars.add(d.name.text);
  }
}

function sharedName(node) {
  if (ts.isPropertyAccessExpression(node) && node.expression.kind === K.ThisKeyword) return 'this.' + node.name.text;
  if (ts.isIdentifier(node) && moduleVars.has(node.text) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return node.text;
  return null;
}

const isAssign = (op) => op >= K.FirstAssignment && op <= K.LastAssignment;
const mutators = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'set', 'add', 'delete', 'clear']);

// awaits, reads and writes of shared variables in one function
function collect(fn) {
  const info = { awaits: [], reads: {}, writes: {}, calls: [] };
  const add = (map, name, value) => (map[name] = map[name] || []).push(value);
  (function visit(node) {
    if (node !== fn.node && ts.isFunctionLike(node)) return; // callbacks have their own awaits
    if (ts.isAwaitExpression(node)) {
      info.awaits.push(node.getStart());
      const c = node.expression;
      if (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) && c.expression.expression.kind === K.ThisKeyword) {
        info.calls.push({ method: c.expression.name.text, pos: node.end, line: lineOf(node.getStart()) });
      }
    }
    const name = sharedName(node);
    if (name) {
      const p = node.parent;
      // a write happens after its right side is done, so use the end position
      if (ts.isBinaryExpression(p) && p.left === node && isAssign(p.operatorToken.kind)) {
        add(info.writes, name, { pos: p.end, line: lineOf(p.getStart()) });
        if (p.operatorToken.kind !== K.EqualsToken) add(info.reads, name, node.getStart()); // x += 1 reads x too
      } else if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
          (p.operator === K.PlusPlusToken || p.operator === K.MinusMinusToken)) {
        add(info.writes, name, { pos: p.end, line: lineOf(p.getStart()) });
        add(info.reads, name, node.getStart());
      } else if (ts.isPropertyAccessExpression(p) && mutators.has(p.name.text) && ts.isCallExpression(p.parent)) {
        add(info.writes, name, { pos: p.parent.end, line: lineOf(p.getStart()) });
      } else {
        add(info.reads, name, node.getStart());
      }
    }
    ts.forEachChild(node, visit);
  })(fn.node);
  return info;
}

// first write that comes after a read and an await in between, or null
// a write inside a method called with `await this.method()` counts as a write at that await
function findRace(fn, infos) {
  const { awaits, reads, writes, calls } = infos.get(fn);
  const allWrites = { ...writes };
  for (const call of calls) {
    const callee = [...infos.keys()].find((f) => f.ref === fn.ref && f.method === call.method);
    if (!callee) continue;
    for (const name of Object.keys(infos.get(callee).writes)) {
      allWrites[name] = [...(allWrites[name] || []), { pos: call.pos, line: call.line }];
    }
  }
  for (const name of Object.keys(allWrites)) {
    for (const w of allWrites[name]) {
      if ((reads[name] || []).some((r) => awaits.some((a) => r < a && a < w.pos))) return { line: w.line, variable: name };
    }
  }
  return null;
}

const funcs = findFunctions(source, true);
const infos = new Map(funcs.map((f) => [f, collect(f)]));
const candidates = [];
for (const f of funcs) {
  if (!has(f.node, K.AsyncKeyword)) continue;
  const race = findRace(f, infos);
  if (race) candidates.push({ function: f.name, ...race });
}
if (candidates.length === 0) { print({ candidates, found: [] }); exit(0); }

// lets us read the module variables after the calls (exported ones live on exports)
const stateCode = `exports.__fc_state = () => ({ ${[...moduleVars]
  .map((v) => `${v}: typeof ${v} !== 'undefined' ? ${v} : exports.${v}`).join(', ')} });`;

function snapshot(mod, self) {
  const snap = {};
  if (self) for (const key of Object.keys(self)) snap['this.' + key] = show(self[key]);
  const vars = mod.__fc_state ? mod.__fc_state() : {};
  for (const key of Object.keys(vars)) snap[key] = show(vars[key]);
  return snap;
}

function finishes(promise, ms = 2000) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([promise.then(() => true), timeout]).finally(() => clearTimeout(timer));
}

// call the function twice on a fresh copy of the file:
// at the same time with the scheduler, or one after the other without it
async function runTwice(f, params, args, s) {
  const mod = loadFile(file, funcs, stateCode);
  const c = getCallable(mod, f);
  if (!c) return null;
  const errors = [];
  const call = () => Promise.resolve()
    .then(() => c.fn.apply(c.self, spread(params, args)))
    .catch((e) => { if (isBug(e)) errors.push(e); });
  let done;
  state.scheduler = s;
  try {
    done = s ? await finishes(s.waitFor(Promise.all([call(), call()]))) : await finishes(call().then(call));
  } finally {
    state.scheduler = null;
  }
  return { done, errors, snap: done ? snapshot(mod, c.self) : null };
}

class Race extends Error {}

async function testFunction(f) {
  const params = paramArbs(f.node);
  const property = fc.asyncProperty(fc.scheduler(), fc.tuple(...params.map((p) => p.arb)), async (s, args) => {
    const one = await runTwice(f, params, args, null);
    const again = await runTwice(f, params, args, null);
    // only use inputs that work when the calls run one after the other
    if (!one || !one.done || one.errors.length) return;

    const both = await runTwice(f, params, args, s);
    if (!both.done) throw new Race('Hang: the calls never finish when they overlap');
    if (both.errors.length) {
      const e = both.errors[0];
      throw new Race(`Crash: ${e.name}: ${String(e.message).split('\n')[0]} when the calls overlap`);
    }
    if (JSON.stringify(one.snap) !== JSON.stringify(again.snap)) return; // changes every run (like a time), can't compare
    const key = Object.keys(one.snap).find((k) => one.snap[k] !== both.snap[k]);
    if (key) throw new Race(`Different state: ${key} is ${both.snap[key]} when the calls overlap, ${one.snap[key]} one after the other`);
  });
  const r = await fc.check(property, { numRuns, seed: 42, endOnFailure: true });
  return r.failed && r.errorInstance instanceof Race ? r.errorInstance.message : null;
}

(async () => {
  const found = [];
  for (const f of funcs.filter((f) => candidates.some((c) => c.function === f.name))) {
    const consequence = await testFunction(f).catch(() => null);
    if (consequence) found.push({ function: f.name, line: candidates.find((c) => c.function === f.name).line, consequence });
  }
  print({ candidates, found });
  exit(0);
})();
