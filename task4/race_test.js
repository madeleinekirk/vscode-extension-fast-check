// find async functions that can race: they read shared state before an await and write it after
// usage: node task4/race_test.js <file.ts>

const path = require('path');
const { ts, K, has, parse, findFunctions, exit } = require('../common/ts_loader');

const file = path.resolve(process.argv[2]);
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
print({ candidates });
exit(0);
