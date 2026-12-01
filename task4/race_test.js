// task 4: async race check with fc.scheduler
// usage: node task4/race_test.js <file.ts> [numRuns]

const path = require('path');
const { ts, K, has, state, fc, parse, findFunctions, loadFile, getCallable, paramArbs, spread, isBug, show, exit } =
  require('../common/ts_loader');

const file = path.resolve(process.argv[2]);
const numRuns = Number(process.argv[3] || 100);
const print = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const source = parse(file);
const lineOf = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;

// shared module let/var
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

// awaits + shared reads/writes
function collect(fn) {
  const info = { awaits: [], reads: {}, writes: {}, calls: [] };
  const add = (map, name, value) => (map[name] = map[name] || []).push(value);
  (function visit(node) {
    if (node !== fn.node && ts.isFunctionLike(node)) return; // skip callbacks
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
      // write pos = end of assignment
      if (ts.isBinaryExpression(p) && p.left === node && isAssign(p.operatorToken.kind)) {
        add(info.writes, name, { pos: p.end, line: lineOf(p.getStart()) });
        if (p.operatorToken.kind !== K.EqualsToken) add(info.reads, name, node.getStart()); // x += 1 is a read too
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

// read -> await -> write (incl. awaited this.method())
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

// static pass
const funcs = findFunctions(source, true);
const infos = new Map(funcs.map((f) => [f, collect(f)]));
const candidates = [];
for (const f of funcs) {
  if (!has(f.node, K.AsyncKeyword)) continue;
  const race = findRace(f, infos);
  if (race) candidates.push({ function: f.name, ...race });
}
if (candidates.length === 0) { print({ candidates, found: [] }); exit(0); }

// read module vars after the calls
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

// two calls: overlapping (s) or one after the other
async function runTwice(f, params, args, s, ctorArgs) {
  const mod = loadFile(file, funcs, stateCode);
  const c = getCallable(mod, f, ctorArgs);
  if (!c) return null;
  const errors = [];
  const call = () => Promise.resolve()
    .then(() => c.fn.apply(c.self, spread(params, args)))
    .catch((e) => { if (isBug(e)) errors.push(e); });
  let done;
  state.scheduler = s || { schedule: (p) => p }; // same fake both runs
  try {
    done = s ? await finishes(s.waitFor(Promise.all([call(), call()]))) : await finishes(call().then(call));
  } finally {
    state.scheduler = null;
  }
  return { done, errors, snap: done ? snapshot(mod, c.self) : null };
}

class Race extends Error {}

// fast-check property
async function testFunction(f) {
  const params = paramArbs(f.node);
  // constructor inputs
  const ctor = f.method && !f.isStatic ? f.node.parent.members.find(ts.isConstructorDeclaration) : null;
  const ctorParams = ctor ? paramArbs(ctor) : [];
  const inputs = fc.tuple(fc.tuple(...params.map((p) => p.arb)), fc.tuple(...ctorParams.map((p) => p.arb)));
  const property = fc.asyncProperty(fc.scheduler(), inputs, async (s, [args, cargs]) => {
    const ctorArgs = spread(ctorParams, cargs);
    const one = await runTwice(f, params, args, null, ctorArgs);
    const again = await runTwice(f, params, args, null, ctorArgs);
    // skip inputs that fail without overlap
    if (!one || !one.done || one.errors.length) return;

    const both = await runTwice(f, params, args, s, ctorArgs);
    if (!both.done) throw new Race('Hang: the calls never finish when they overlap');
    if (both.errors.length) {
      const e = both.errors[0];
      throw new Race(`Crash: ${e.name}: ${String(e.message).split('\n')[0]} when the calls overlap`);
    }
    if (JSON.stringify(one.snap) !== JSON.stringify(again.snap)) return; // value changes every run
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
