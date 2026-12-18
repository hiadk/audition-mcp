// ES3 conformance check for ExtendScript sources: syntax (acorn, ecmaVersion 3) + a scan for ES5+ library calls.
import { readFileSync } from 'node:fs';
import * as acorn from 'acorn';

const RESERVED = new Set(('abstract boolean break byte case catch char class const continue debugger default delete do double else enum export extends ' +
  'false final finally float for function goto if implements import in instanceof int interface long native new null package private protected ' +
  'public return short static super switch synchronized this throw throws transient true try typeof var void volatile while with').split(' '));
const ES5_STATIC = { Object: ['keys', 'values', 'entries', 'assign', 'create', 'defineProperty', 'freeze', 'getOwnPropertyNames', 'getPrototypeOf'],
  Array: ['isArray', 'from', 'of'], Date: ['now'], Number: ['isFinite', 'isNaN', 'isInteger', 'parseFloat', 'parseInt'], JSON: ['parse', 'stringify'],
  Math: ['trunc', 'sign', 'log2', 'log10', 'hypot', 'cbrt'] };
const ES5_METHODS = new Set(['forEach', 'map', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'includes', 'trim', 'trimStart',
  'trimEnd', 'startsWith', 'endsWith', 'repeat', 'padStart', 'padEnd', 'bind', 'toISOString', 'flat', 'flatMap', 'fill', 'at', 'replaceAll', 'matchAll',
  'lastIndexOfArr']);

export function check(file) {
  const src = readFileSync(file, 'utf8');
  const problems = [];
  let ast;
  try {
    ast = acorn.parse(src, { ecmaVersion: 3, allowReserved: false, locations: true });
  } catch (e) {
    return [`syntax (ES3): ${e.message}`];
  }
  const where = (n) => `line ${n.loc.start.line}`;
  (function walk(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'MemberExpression':
        if (!node.computed && node.property.type === 'Identifier') {
          const name = node.property.name;
          if (RESERVED.has(name)) problems.push(`${where(node)}: reserved word used as property name ".${name}"`);
          if (node.object.type === 'Identifier' && ES5_STATIC[node.object.name] && ES5_STATIC[node.object.name].includes(name))
            problems.push(`${where(node)}: ${node.object.name}.${name} does not exist in ES3`);
          if (node.object.type === 'Identifier' && node.object.name === 'JSON') problems.push(`${where(node)}: JSON does not exist in ExtendScript`);
          if (ES5_METHODS.has(name) && parent && parent.type === 'CallExpression' && parent.callee === node)
            problems.push(`${where(node)}: .${name}() does not exist in ES3`);
          // Array.prototype.indexOf is ES5; String.prototype.indexOf is fine. Flag for manual review unless the receiver is obviously a string.
          if ((name === 'indexOf' || name === 'lastIndexOf') && parent && parent.type === 'CallExpression' && parent.callee === node)
            (check.indexOfSites ||= []).push(`${where(node)}: ${src.slice(node.object.start, node.object.end).slice(0, 60)}.${name}(...)`);
        }
        if (node.computed && node.object.type !== 'ThisExpression' && node.property.type === 'Literal' && typeof node.property.value === 'number' &&
            node.object.type === 'Identifier' && /^(s|str|text|line|code|name|nm)$/.test(node.object.name))
          problems.push(`${where(node)}: string[index] is not ES3 - use charAt()`);
        break;
      case 'Property':
        if (node.key.type === 'Identifier' && RESERVED.has(node.key.name)) problems.push(`${where(node)}: reserved word used as object key "${node.key.name}"`);
        if (node.kind !== 'init') problems.push(`${where(node)}: getters/setters are not ES3`);
        break;
      case 'ConditionalExpression':
        if ((node.consequent.type === 'ConditionalExpression' || node.alternate.type === 'ConditionalExpression')) {
          const inner = node.alternate.type === 'ConditionalExpression' ? node.alternate : node.consequent;
          if (src[inner.start - 1] !== '(') problems.push(`${where(node)}: nested ?: without parentheses (ExtendScript parses these wrongly)`);
        }
        break;
      case 'FunctionExpression':
        if (node.id) problems.push(`${where(node)}: named function expression (buggy scoping in ES3 engines)`);
        break;
      case 'ObjectExpression': {
        const tail = src.slice(node.properties.length ? node.properties[node.properties.length - 1].end : node.start, node.end);
        if (/,\s*}$/.test(tail)) problems.push(`${where(node)}: trailing comma in object literal`);
        break;
      }
      case 'ArrayExpression': {
        const tail = src.slice(node.elements.length && node.elements[node.elements.length - 1] ? node.elements[node.elements.length - 1].end : node.start, node.end);
        if (/,\s*]$/.test(tail)) problems.push(`${where(node)}: trailing comma in array literal`);
        break;
      }
      case 'LogicalExpression':
        // a || b && c style mixes: require explicit parentheses
        for (const side of [node.left, node.right]) {
          if (side.type === 'LogicalExpression' && side.operator !== node.operator && src[side.start - 1] !== '(')
            problems.push(`${where(node)}: mixed && / || without parentheses`);
        }
        break;
    }
    for (const key of Object.keys(node)) {
      const v = node[key];
      if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c, node));
      else if (v && typeof v.type === 'string') walk(v, node);
    }
  })(ast, null);
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let bad = 0;
  for (const f of process.argv.slice(2)) {
    const problems = check(f);
    if (problems.length) { bad++; console.log(`✗ ${f}`); problems.forEach((p) => console.log('   ' + p)); }
    else console.log(`✓ ${f} is ES3-clean`);
  }
  if (process.argv.includes('--indexof') || true) {
    const sites = check.indexOfSites || [];
    console.log(`indexOf call sites to eyeball (must all be strings): ${sites.length}`);
    sites.forEach((s) => console.log('   ' + s));
  }
  process.exit(bad ? 1 : 0);
}
