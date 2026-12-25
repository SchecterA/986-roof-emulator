/*
Runs an Arduino sketch (a practical subset of C++) in JavaScript on a virtual clock.
  compile(source) -> program, or throws SketchError with a line number
  new Sim(program) -> a powered-up board; set() inputs, advance() time, read out()
Integer widths follow AVR: int is 16-bit and wraps.
Timing is approximate: about 1 us per statement plus a few us per I/O call. delay() is exact.
*/
(function (root) {
'use strict';

const WIRING = { inOpen: 6, inClose: 5, outOpen: 8, outClose: 7, led: 17 };

class SketchError extends Error {
  constructor(msg, line) { super(line ? `Line ${line}: ${msg}` : msg); this.line = line; }
}

// ---------- Types ----------
const T = {
  i8: { b: 8, s: 1 }, u8: { b: 8, s: 0 }, i16: { b: 16, s: 1 }, u16: { b: 16, s: 0 },
  i32: { b: 32, s: 1 }, u32: { b: 32, s: 0 }, bool: { b: 1, s: 0 },
  float: { f: 1 }, str: { str: 1 }, void: { v: 1 },
};
const NAMED = {
  int: T.i16, bool: T.bool, boolean: T.bool, byte: T.u8, char: T.i8, word: T.u16, float: T.float,
  double: T.float, void: T.void, String: T.str, size_t: T.u16, int8_t: T.i8, uint8_t: T.u8,
  int16_t: T.i16, uint16_t: T.u16, int32_t: T.i32, uint32_t: T.u32,
};
const MODIFIERS = new Set(['unsigned', 'signed', 'long', 'short', 'const', 'static', 'volatile', 'constexpr']);
const CONSTS = {
  HIGH: 1, LOW: 0, true: 1, false: 0, INPUT: 0, OUTPUT: 1, INPUT_PULLUP: 2, DEC: 10, HEX: 16, BIN: 2, OCT: 8,
};

function wrap(js, t) {
  switch (t) {
    case T.i8: return `(${js}<<24>>24)`;
    case T.u8: return `(${js}&255)`;
    case T.i16: return `(${js}<<16>>16)`;
    case T.u16: return `(${js}&65535)`;
    case T.i32: return `(${js}|0)`;
    case T.u32: return `(${js}>>>0)`;
    case T.bool: return `(${js}?1:0)`;
    case T.float: return `Math.fround(${js})`;
  }
  return js;
}
function conv(e, t, line) {
  if (e.t === t) return e.js;
  if (t === T.str) return `String(${e.js})`;
  if (e.t.str) throw new SketchError('text used where a number is expected', line);
  if (e.t.v) throw new SketchError('this function returns nothing, so its result cannot be used', line);
  if (e.t.arr || t.arr) throw new SketchError('an array cannot be used here', line);
  return wrap(e.t.f && !t.f && t !== T.bool ? `Math.trunc(${e.js})` : `(${e.js})`, t);
}
const promote = t => (t.f || t.b >= 16 ? t : T.i16);
function common(a, b) {
  if (a.f || b.f) return T.float;
  a = promote(a); b = promote(b);
  if (a.b !== b.b) return a.b > b.b ? a : b;
  return a.s ? b : a;
}

// ---------- Tokens ----------
function tokenize(src) {
  const toks = [], defs = new Map();
  let i = 0, line = 1;
  const re = /(\s+)|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(#[^\n]*)|(\d*\.\d+f?|\d+\.f?|0[xX][\da-fA-F]+[uUlL]*|0[bB][01]+[uUlL]*|\d+[uUlL]*)|([A-Za-z_]\w*)|("(?:\\.|[^"\\\n])*")|('(?:\\.|[^'\\\n])')|(<<=|>>=|::|\+\+|--|&&|\|\||<<|>>|[-+*\/%&|^=!<>]=|[-+*\/%&|^!~<>=?:;,.(){}\[\]])/y;
  while (i < src.length) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new SketchError(`unexpected character ${JSON.stringify(src[i])}`, line);
    const s = m[0];
    if (m[3]) {
      const d = /^#\s*define\s+([A-Za-z_]\w*)(\()?\s*(.*?)\s*$/.exec(s.replace(/\/\/.*|\/\*.*?\*\//g, ''));
      if (d) {
        if (d[2]) throw new SketchError('#define with arguments is not supported by the emulator', line);
        defs.set(d[1], tokenize(d[3]).slice(0, -1));
      } else if (!/^#\s*(include|pragma)/.test(s)) {
        throw new SketchError(`${s.trim()} is not supported by the emulator`, line);
      }
    } else if (m[4]) toks.push({ k: 'num', v: s, line });
    else if (m[5]) {
      const expand = (name, seen) => {
        const d = defs.get(name);
        if (!d || seen.includes(name)) return [{ k: 'id', v: name, line }];
        return d.flatMap(t => (t.k === 'id' ? expand(t.v, [...seen, name]) : [{ ...t, line }]));
      };
      toks.push(...expand(s, []));
    } else if (m[6]) toks.push({ k: 'str', v: s, line });
    else if (m[7]) toks.push({ k: 'chr', v: s, line });
    else if (m[8]) toks.push({ k: 'op', v: s, line });
    line += s.split('\n').length - 1;
    i += s.length;
  }
  toks.push({ k: 'end', v: 'end of file', line });
  return toks;
}

// ---------- Compiler: tokens straight to JavaScript ----------
const PREC = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];
const BUILTIN = {
  pinMode: [T.void, [T.u8, T.u8]], digitalWrite: [T.void, [T.u8, T.u8]], digitalRead: [T.i16, [T.u8]],
  millis: [T.u32, []], micros: [T.u32, []], delay: [T.void, [T.u32]], delayMicroseconds: [T.void, [T.u16]],
};

function compile(source) {
  const toks = tokenize(source);
  let p = 0, uid = 0, fn = null, loops = 0, breaks = 0;
  const types = new Map(), funcs = new Map(), scopes = [new Map()], watched = [], hoisted = [];
  const peek = (n = 0) => toks[Math.min(p + n, toks.length - 1)];
  const at = v => peek().v === v && peek().k !== 'str' && peek().k !== 'chr';
  const fail = (msg, t = peek()) => { throw new SketchError(msg, t.line); };
  const next = () => toks[p < toks.length - 1 ? p++ : p];
  const eat = v => (at(v) ? (next(), true) : false);
  function need(v) {
    if (at(v)) return next();
    // A missing ; or ) belongs to the line before, where the previous token was.
    fail(`expected "${v}" before "${peek().v}"`, v === ';' || v === ')' ? toks[Math.max(0, p - 1)] : peek());
  }
  const ident = () => (peek().k === 'id' ? next().v : fail(`expected a name, found "${peek().v}"`));
  const lookup = n => { for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(n)) return scopes[i].get(n); };
  const isType = (t = peek()) => t.k === 'id' && !lookup(t.v) && (MODIFIERS.has(t.v) || Object.hasOwn(NAMED, t.v) || types.has(t.v) || t.v === 'enum');

  function parseType() {
    let uns = false, long = false, short = false, stat = false, konst = false, base = null;
    const start = peek();
    for (;;) {
      const t = peek();
      if (t.k !== 'id') break;
      if (MODIFIERS.has(t.v)) {
        if (t.v === 'unsigned') uns = true; else if (t.v === 'long') long = true; else if (t.v === 'short') short = true;
        else if (t.v === 'static') stat = true; else if (t.v === 'const' || t.v === 'constexpr') konst = true;
        next();
      } else if (!base && t.v === 'enum') { next(); base = types.get(ident()) || fail('unknown enum', t); }
      else if (!base && (Object.hasOwn(NAMED, t.v) || types.has(t.v)) && !(uns || long || short ? !Object.hasOwn(NAMED, t.v) : false)) { base = types.get(t.v) || NAMED[t.v]; next(); }
      else break;
    }
    if (!base && !uns && !long && !short && toks[p - 1].v !== 'signed') fail(`expected a type, found "${peek().v}"`, start);
    let t = base || T.i16;
    if (long && t !== T.float) t = uns ? T.u32 : T.i32;
    else if (uns) t = t === T.i8 ? T.u8 : T.u16;
    if (at('*')) { if (t !== T.i8) fail('pointers are not supported by the emulator'); next(); t = T.str; }
    if (at('&')) fail('references are not supported by the emulator');
    return { t, stat, konst };
  }

  function declare(name, t, konst, line, global) {
    const s = scopes[scopes.length - 1];
    if (s.has(name)) throw new SketchError(`"${name}" is already declared`, line);
    const v = { js: `v${uid++}_${name}`, t, konst };
    s.set(name, v);
    if (global) watched.push([name, v]);
    return v;
  }

  // ----- Expressions: return {js, t, lv, simple} -----
  function binary(op, a, b, line) {
    if (op === '&&' || op === '||') return { js: `((${a.js})${op}(${b.js})?1:0)`, t: T.bool };
    if (a.t.str || b.t.str) {
      if (op === '+') return { js: `(${conv(a, T.str)}+${conv(b, T.str)})`, t: T.str };
      if (op === '==' || op === '!=') return { js: `(${a.js}${op}=${b.js}?1:0)`, t: T.bool };
      throw new SketchError(`"${op}" does not work on text`, line);
    }
    if (op === '<<' || op === '>>') {
      const t = promote(a.t), x = conv(a, t, line), y = conv(b, T.u8, line);
      if (t.f) throw new SketchError(`"${op}" needs whole numbers`, line);
      return { js: wrap(`(${x}${op === '>>' && !t.s ? '>>>' : op}${y})`, t), t };
    }
    const t = common(a.t, b.t), x = conv(a, t, line), y = conv(b, t, line);
    if (['==', '!=', '<', '>', '<=', '>='].includes(op)) return { js: `(${x}${op}${y}?1:0)`, t: T.bool };
    if (t.f && '%&|^'.includes(op)) throw new SketchError(`"${op}" needs whole numbers`, line);
    if (op === '*' && !t.f) return { js: wrap(`Math.imul(${x},${y})`, t), t };
    if (op === '/' && !t.f) return { js: wrap(`rt.div(${x},${y},${line})`, t), t };
    if (op === '%') return { js: wrap(`rt.mod(${x},${y},${line})`, t), t };
    return { js: wrap(`(${x}${op}${y})`, t), t };
  }
  function store(lv, js, tok) {
    if (!lv.lv) fail('the left side cannot be assigned to', tok);
    if (lv.konst) fail('a const value cannot be changed', tok);
    return `(${lv.js}=${js})`;
  }
  function update(lv, op, rhs, tok) {
    if (lv.lv && !lv.simple) fail(`"${tok.v}" on an array item with a calculated index is not supported; use a simple index`, tok);
    return store(lv, conv(binary(op, lv, rhs, tok.line), lv.t, tok.line), tok);
  }
  function expr() { let e = assign(); while (at(',')) { next(); const b = assign(); e = { js: `(${e.js},${b.js})`, t: b.t }; } return e; }
  function assign() {
    const a = ternary(), tok = peek();
    if (tok.k !== 'op') return a;
    if (tok.v === '=') { next(); const b = assign(); return { js: store(a, conv(b, a.t, tok.line), tok), t: a.t }; }
    if (/^(<<|>>|[-+*\/%&|^])=$/.test(tok.v)) { next(); const b = assign(); return { js: update(a, tok.v.slice(0, -1), b, tok), t: a.t }; }
    return a;
  }
  function ternary() {
    const c = level(0);
    if (!at('?')) return c;
    const line = next().line, a = expr(); need(':');
    const b = assign(), t = a.t === b.t ? a.t : a.t.str || b.t.str ? T.str : common(a.t, b.t);
    return { js: `((${c.js})?${conv(a, t, line)}:${conv(b, t, line)})`, t };
  }
  function level(n) {
    if (n === PREC.length) return unary();
    let a = level(n + 1);
    while (peek().k === 'op' && PREC[n].includes(peek().v)) { const o = next(); a = binary(o.v, a, level(n + 1), o.line); }
    return a;
  }
  const ONE = { js: '1', t: T.i16 };
  function unary() {
    const t = peek();
    if (t.k === 'op') {
      if (t.v === '!') { next(); return { js: `((${unary().js})?0:1)`, t: T.bool }; }
      if (t.v === '-' || t.v === '+') { next(); return binary(t.v, { js: '0', t: T.i16 }, unary(), t.line); }
      if (t.v === '~') { next(); const e = unary(), ty = promote(e.t); return { js: wrap(`(~${conv(e, ty, t.line)})`, ty), t: ty }; }
      if (t.v === '++' || t.v === '--') { next(); const e = unary(); return { js: update(e, t.v[0], ONE, t), t: e.t }; }
      if (t.v === '*' || t.v === '&') fail('pointers are not supported by the emulator');
      if (t.v === '(' && isType(peek(1))) { next(); const ty = parseType().t; need(')'); return { js: conv(unary(), ty, t.line), t: ty }; }
    }
    return postfix();
  }
  function postfix() {
    let e = primary();
    for (;;) {
      const t = peek();
      if (t.k !== 'op') return e;
      if (t.v === '[') {
        next();
        if (!e.t.arr) fail('this is not an array', t);
        const i = expr(); need(']');
        e = { js: `${e.js}[rt.idx(${conv(i, T.i32, t.line)},${e.t.n},${t.line})]`, t: e.t.arr, lv: 1, konst: e.konst, simple: /^[\w]+$/.test(i.js) };
      } else if (t.v === '++' || t.v === '--') { next(); e = { js: `rt.first(${e.js},${update(e, t.v[0], ONE, t)})`, t: e.t }; }
      else if (t.v === '.') fail('objects and structs are not supported by the emulator', t);
      else return e;
    }
  }
  function args() {
    const a = []; need('(');
    if (!at(')')) do a.push(assign()); while (eat(','));
    need(')'); return a;
  }
  function primary() {
    const t = next();
    if (t.k === 'num') {
      const s = t.v.toLowerCase();
      if (!/^0x/.test(s) && /[.f]/.test(s)) return { js: `Math.fround(${parseFloat(s)})`, t: T.float };
      const d = s.replace(/[ul]+$/, ''), v = /^0[0-7]+$/.test(d) ? parseInt(d, 8) : Number(d);
      const u = /u/.test(s), l = /l$|lu$/.test(s), hex = /^0[xb]/.test(s);
      const ty = !l && !u && v <= 32767 ? T.i16 : !l && (u || hex) && v <= 65535 ? T.u16 : !u && v <= 2147483647 ? T.i32 : T.u32;
      return { js: String(v), t: ty };
    }
    if (t.k === 'str') { let v = JSON.parse(t.v.replace(/\\0/g, '').replace(/\\'/g, "'")); while (peek().k === 'str') v += JSON.parse(next().v); return { js: JSON.stringify(v), t: T.str }; }
    if (t.k === 'chr') { const c = { '\\n': '\n', '\\r': '\r', '\\t': '\t', '\\0': '\0' }[t.v.slice(1, -1)] ?? t.v.slice(-2, -1); return { js: String(c.charCodeAt(0)), t: T.i8 }; }
    if (t.v === '(') { const e = expr(); need(')'); return { ...e, js: e.lv ? e.js : `(${e.js})` }; }
    if (t.k !== 'id') fail(`unexpected "${t.v}"`, t);
    if (at('::')) { next(); const n = ident(), v = lookup(`${t.v}::${n}`); return v || fail(`unknown name ${t.v}::${n}`, t); }
    const v = lookup(t.v);
    if (v) return { js: v.js, t: v.t, lv: !v.t.arr && !v.lit, konst: v.konst, simple: 1 };
    if (t.v === 'Serial') return serial(t);
    if (t.v === 'EEPROM') return eeprom(t);
    if (t.v === 'F' && at('(')) { const a = args(); return a[0]; }
    if (t.v === 'static_cast') { need('<'); const ty = parseType().t; need('>'); const a = args(); return { js: conv(a[0], ty, t.line), t: ty }; }
    if (Object.hasOwn(NAMED, t.v) && at('(')) { const a = args(); return { js: conv(a[0] || fail('a value is needed', t), NAMED[t.v], t.line), t: NAMED[t.v] }; }
    if (Object.hasOwn(CONSTS, t.v)) return { js: String(CONSTS[t.v]), t: t.v === 'true' || t.v === 'false' ? T.bool : T.i16 };
    if (at('(')) return call(t);
    fail(`"${t.v}" is not declared`, t);
  }
  function call(t) {
    const a = args(), n = t.v, f = funcs.get(n);
    const check = k => { if (a.length !== k) fail(`${n}() takes ${k} value${k === 1 ? '' : 's'}, but got ${a.length}`, t); };
    if (f) { check(f.params.length); return { js: `(yield* ${f.js}(${a.map((x, i) => conv(x, f.params[i], t.line))}))`, t: f.t }; }
    if (Object.hasOwn(BUILTIN, n)) {
      const [ty, ps] = BUILTIN[n]; check(ps.length);
      const c = `rt.${n}(${a.map((x, i) => conv(x, ps[i], t.line))})`;
      return { js: n.startsWith('delay') ? `(yield* ${c})` : c, t: ty };
    }
    if (n === 'min' || n === 'max') { check(2); const ty = common(a[0].t, a[1].t); return { js: `Math.${n}(${conv(a[0], ty, t.line)},${conv(a[1], ty, t.line)})`, t: ty }; }
    if (n === 'abs') { check(1); const ty = promote(a[0].t); return { js: wrap(`Math.abs(${conv(a[0], ty, t.line)})`, ty), t: ty }; }
    if (n === 'constrain') { check(3); const ty = common(common(a[0].t, a[1].t), a[2].t), [x, lo, hi] = a.map(e => conv(e, ty, t.line)); return { js: `Math.min(${hi},Math.max(${lo},${x}))`, t: ty }; }
    fail(`"${n}()" is not in the sketch or not supported by the emulator`, t);
  }
  function eeprom(t) {
    need('.');
    const m = ident(), a = args(), want = { read: 1, write: 2, update: 2, length: 0 }[m];
    if (want === undefined) fail(`EEPROM.${m}() is not supported by the emulator`, t);
    if (a.length !== want) fail(`EEPROM.${m}() takes ${want} value${want === 1 ? '' : 's'}, but got ${a.length}`, t);
    if (m === 'length') return { js: '1024', t: T.u16 };
    if (m === 'read') return { js: `rt.eeRead(${conv(a[0], T.i16, t.line)})`, t: T.u8 };
    return { js: `rt.eeWrite(${conv(a[0], T.i16, t.line)},${conv(a[1], T.u8, t.line)},${m === 'update' ? 1 : 0})`, t: T.void };
  }
  function serial(t) {
    if (!eat('.')) return { js: '1', t: T.bool };
    const m = ident(), a = args();
    if (m === 'begin' || m === 'flush' || m === 'end') return { js: `(${a.map(x => x.js).join(',') || 0},0)`, t: T.void };
    if (m === 'available') return { js: '0', t: T.i16 };
    if (m === 'read') return { js: '-1', t: T.i16 };
    if (m === 'print' || m === 'println') {
      const v = a[0] ? (a[0].t === T.i8 ? `String.fromCharCode(${a[0].js})` : a[0].t.f ? `(${a[0].js}).toFixed(${a[1] ? a[1].js : 2})` : a[1] ? `(${a[0].js}).toString(${a[1].js}).toUpperCase()` : a[0].js) : '""';
      return { js: `rt.print(${v},${m === 'println' ? 1 : 0})`, t: T.void };
    }
    fail(`Serial.${m}() is not supported by the emulator`, t);
  }

  // ----- Statements -----
  const TICK = 'if((rt.t+=1)>=rt.lim)yield;';
  function vars(global) {
    const { t: base, stat, konst } = parseType();
    let out = '';
    do {
      const tok = peek(), name = ident();
      let t = base, init;
      if (base.v) fail('a variable cannot be void', tok);
      if (eat('[')) {
        let n = null;
        if (!at(']')) { const e = expr(); if (!/^[\d()<> &|]+$/.test(e.js)) fail('array size must be a plain number in the emulator', tok); n = Function(`return ${e.js}`)(); }
        need(']');
        if (at('[')) fail('arrays of arrays are not supported by the emulator');
        const items = [];
        if (eat('=')) { need('{'); while (!at('}')) { items.push(conv(assign(), base, tok.line)); if (!eat(',')) break; } need('}'); }
        n ??= items.length;
        if (items.length > n) fail('too many values for this array', tok);
        while (items.length < n) items.push(base.str ? '""' : '0');
        t = { arr: base, n }; init = `[${items}]`;
      } else if (eat('=')) init = conv(assign(), t, tok.line);
      else if (at('(') || at('{')) fail('write "= value" to set a starting value in the emulator');
      else init = global || stat ? (t.str ? '""' : '0') : `rt.junk(${JSON.stringify(name)},${tok.line})`;
      const v = declare(name, t, konst, tok.line, global || stat);
      if (stat && !global) hoisted.push(`let ${v.js}=${init};`); else out += `let ${v.js}=${init};`;
    } while (eat(','));
    need(';');
    return out;
  }
  function enumDecl() {
    need('enum');
    const cls = eat('class') || eat('struct'), name = at('{') || at(':') ? null : ident();
    if (eat(':')) parseType();
    need('{');
    let v = 0;
    while (!at('}')) {
      const tok = peek(), n = ident();
      if (eat('=')) { const neg = eat('-'), k = next(); if (k.k !== 'num') fail('enum values must be plain numbers in the emulator', k); v = (neg ? -1 : 1) * Number(k.v); }
      const key = cls ? `${name}::${n}` : n, s = scopes[scopes.length - 1];
      if (s.has(key)) fail(`"${key}" is already declared`, tok);
      s.set(key, { js: `(${v++})`, t: T.i16, konst: 1, lit: 1 });
      if (!eat(',')) break;
    }
    need('}'); need(';');
    if (name) types.set(name, T.i16);
  }
  const isEnumDecl = () => at('enum') && [1, 2, 3, 4, 5].some(k => peek(k).v === '{') && ![1, 2, 3].some(k => peek(k).v === ';' || peek(k).v === '=');
  function block() {
    need('{'); scopes.push(new Map());
    let s = '';
    while (!at('}')) { if (peek().k === 'end') fail('a "}" is missing'); s += stmt(); }
    next(); scopes.pop();
    return `{${TICK}${s}}`;
  }
  const paren = () => { need('('); const e = expr(); need(')'); return e.js; };
  function body(isLoop) { if (isLoop) { loops++; breaks++; } const s = at('{') ? block() : `{${stmt()}}`; if (isLoop) { loops--; breaks--; } return s; }
  function stmt() {
    const t = peek();
    if (at('{')) return block();
    if (eat(';')) return TICK;
    if (isEnumDecl()) { enumDecl(); return ''; }
    if (isType() && peek(1).v !== '(') return TICK + vars(false);
    if (t.k === 'id') switch (t.v) {
      case 'if': { next(); const c = paren(), a = body(); return `${TICK}if(${c})${a}${eat('else') ? `else ${body()}` : ''}`; }
      case 'while': { next(); const c = paren(); return `while(${c}){${TICK}${body(true)}}`; }
      case 'do': { next(); const b = body(true); need('while'); const c = paren(); need(';'); return `do{${TICK}${b}}while(${c});`; }
      case 'for': {
        next(); need('('); scopes.push(new Map());
        const a = at(';') ? (next(), '') : isType() ? vars(false) : (e => (need(';'), `${e.js};`))(expr());
        const c = at(';') ? '1' : expr().js; need(';');
        const u = at(')') ? '' : expr().js; need(')');
        const b = body(true); scopes.pop();
        return `{${a}for(;${c};${u}){${TICK}${b}}}`;
      }
      case 'switch': {
        next(); const c = paren(); need('{'); scopes.push(new Map()); breaks++;
        let s = '';
        while (!at('}')) {
          if (peek().k === 'end') fail('a "}" is missing');
          if (eat('case')) { const e = ternary(); need(':'); s += `case ${e.js}:`; } else if (eat('default')) { need(':'); s += 'default:'; } else s += stmt();
        }
        next(); scopes.pop(); breaks--;
        return `${TICK}switch(${c}){${s}}`;
      }
      case 'break': case 'continue': next(); need(';'); if (t.v === 'break' ? !breaks : !loops) fail(`"${t.v}" is not inside a loop`, t); return `${t.v};`;
      case 'return': {
        next();
        if (eat(';')) { if (!fn.t.v) fail('this function must return a value', t); return 'return;'; }
        if (fn.t.v) fail('a void function cannot return a value', t);
        const e = expr(); need(';'); return `return ${conv(e, fn.t, t.line)};`;
      }
      case 'else': fail('"else" has no matching "if"', t); break;
      case 'struct': case 'class': case 'goto': fail(`"${t.v}" is not supported by the emulator`, t);
    }
    const e = expr(); need(';');
    return `${TICK}${e.js};`;
  }
  function header() {
    const t = parseType().t, tok = peek(), name = ident(), params = []; need('(');
    if (at('void') && peek(1).v === ')') next();
    if (!at(')')) do { const pt = parseType().t; params.push([pt, peek().k === 'id' ? next().v : `_${uid++}`, peek().line]); if (at('[')) fail('array parameters are not supported by the emulator'); } while (eat(','));
    need(')');
    return { t, name, params, tok };
  }

  // Arduino lets functions be used before they are defined, so find their headers first.
  let depth = 0;
  for (p = 0; p < toks.length - 1; p++) {
    if (at('{')) depth++; else if (at('}')) depth--;
    if (depth || peek().k !== 'id' || peek(1).v !== '(' || p === 0 || toks[p - 1].k !== 'id' || !(Object.hasOwn(NAMED, toks[p - 1].v) || MODIFIERS.has(toks[p - 1].v))) continue;
    const save = p;
    while (p > 0 && toks[p - 1].k === 'id' && (Object.hasOwn(NAMED, toks[p - 1].v) || MODIFIERS.has(toks[p - 1].v))) p--;
    const h = header();
    if (at('{') && funcs.has(h.name) && funcs.get(h.name).def) fail(`function "${h.name}" is defined twice`, h.tok);
    funcs.set(h.name, { js: `f_${h.name}`, t: h.t, params: h.params.map(x => x[0]), def: at('{') || funcs.get(h.name)?.def });
    p = save;
  }
  for (const [n, f] of funcs) if (!f.def) fail(`function "${n}" has no body`);

  p = 0;
  let globals = '', code = '';
  while (peek().k !== 'end') {
    if (eat(';')) continue;
    if (isEnumDecl()) { enumDecl(); continue; }
    if (at('struct') || at('class')) fail(`"${peek().v}" is not supported by the emulator`);
    if (at('}')) fail('there is an extra "}"');
    const save = p;
    parseType(); const isFn = peek().k === 'id' && peek(1).v === '(' && funcs.has(peek().v);
    p = save;
    if (!isFn) { globals += vars(true); continue; }
    const h = header();
    if (eat(';')) continue;
    fn = h; scopes.push(new Map());
    const ps = h.params.map(([t, n, line]) => declare(n, t, false, line).js), b = block();
    scopes.pop();
    code += `function* f_${h.name}(${ps}){rt.t+=1;${b}${h.t.v ? '' : `rt.noReturn(${JSON.stringify(h.name)});return 0;`}}\n`;
  }
  for (const n of ['setup', 'loop']) if (!funcs.has(n)) throw new SketchError(`the sketch has no ${n}() function`);
  if (/yield/.test(globals + hoisted.join(''))) throw new SketchError('starting values of global variables cannot call sketch functions in the emulator');
  const seen = watched.filter(([, v]) => !v.konst);
  const js = `'use strict';${globals}${hoisted.join('')}\n${code}
return {*main(){yield* f_setup();for(;;){rt.loops++;${TICK}yield* f_loop();}},peek:()=>({${seen.map(([n, v]) => `${JSON.stringify(n)}:${v.js}`)}})};`;
  return { make: new Function('rt', js), js };
}

// ---------- Board ----------
const blankMemory = () => new Uint8Array(1024).fill(255);
class Sim {
  // memory is the EEPROM contents. Pass the same array again to keep it between boards.
  constructor(program, wiring = WIRING, memory = blankMemory()) {
    this.w = wiring; this.program = program; this.eeprom = memory; this.eeWrites = 0;
    this.t = 0; this.lim = 0; this.loops = 0;      // microseconds
    this.mode = {}; this.latch = {}; this.level = { [wiring.inOpen]: 0, [wiring.inClose]: 0 };
    this.trace = []; this.serial = []; this.warnings = []; this.events = []; this.newLine = true;
    this.boot();
  }
  boot() { this.on = true; this.bootT = this.t; this.newLine = true; this.cpu = this.program.make(this); this.main = this.cpu.main(); }
  // Losing power drops the outputs and all variables. EEPROM stays.
  power(v) {
    if (!!v === this.on) return;
    if (v) this.boot();
    else {
      for (const pin of [this.w.outOpen, this.w.outClose]) if (this.out(pin)) this.trace.push({ t: this.t, pin, v: 0 });
      this.on = false; this.mode = {}; this.latch = {};
    }
    this.trace.push({ t: this.t, pin: 'power', v: v ? 1 : 0 });
  }
  // Pressed = 1. The 10k pull-down gives 0 when released.
  set(pin, v) { if (pin === 'power') this.power(v); else if (this.level[pin] !== v) { this.level[pin] = v; this.trace.push({ t: this.t, pin, v }); } }
  schedule(events) { const t0 = this.t; this.events.push(...events.map(([ms, pin, v]) => ({ t: t0 + ms * 1000, pin, v }))); this.events.sort((a, b) => a.t - b.t); }
  advance(us) { this.runTo(this.t + us); }
  runTo(end) {
    for (;;) {
      const e = this.events[0], stop = e && e.t < end ? e.t : end;
      this.lim = stop;
      if (!this.on) this.t = Math.max(this.t, stop);
      while (this.t < stop) this.main.next();
      if (e && e.t <= this.t) { this.events.shift(); this.set(e.pin, e.v); } else return;
    }
  }
  out(pin) { return this.mode[pin] === 1 && this.latch[pin] ? 1 : 0; }
  vars() { return this.cpu.peek(); }
  warn(m) { if (!this.warnings.includes(m)) this.warnings.push(m); }
  isInput(pin) { return pin === this.w.inOpen || pin === this.w.inClose; }
  change(pin, f) { const a = this.out(pin); f(); const v = this.out(pin); if (a !== v) this.trace.push({ t: this.t, pin, v }); }

  pinMode(pin, m) {
    this.t += 4;
    if (this.isInput(pin) && m === 1) this.warn(`Pin ${pin} is wired to the roof switch but is set as OUTPUT. Pressing the switch could damage the board.`);
    if (this.isInput(pin) && m === 2) this.warn(`Pin ${pin} uses INPUT_PULLUP, which fights the external 10k pull-down. On the real board it may not read cleanly.`);
    this.change(pin, () => { this.mode[pin] = m; });
  }
  digitalWrite(pin, v) {
    this.t += 4;
    if (this.mode[pin] !== 1 && v) this.warn(`digitalWrite(${pin}, HIGH) was called but pin ${pin} is not set as OUTPUT, so it drives nothing.`);
    this.change(pin, () => { this.latch[pin] = v ? 1 : 0; });
  }
  digitalRead(pin) {
    this.t += 4;
    if (this.mode[pin] === 1) return this.latch[pin] ? 1 : 0;
    if (this.isInput(pin)) return this.level[pin];
    if (this.mode[pin] === 2) return 1;
    this.warn(`Pin ${pin} is read but nothing is wired to it. It would float on the real board; the emulator reads LOW.`);
    return 0;
  }
  millis() { this.t += 2; return Math.floor((this.t - this.bootT) / 1000) >>> 0; }
  micros() { this.t += 3; return (Math.floor((this.t - this.bootT) / 4) * 4) >>> 0; }
  *delay(ms) { yield* this.sleep(ms * 1000); }
  *delayMicroseconds(us) { yield* this.sleep(us); }
  *sleep(us) { const wake = this.t + us; while (this.lim < wake) { this.t = Math.max(this.t, this.lim); yield; } this.t = Math.max(this.t, wake); }
  print(v, nl) {
    this.t += 20;
    if (this.newLine) this.serial.push({ t: this.t, s: '' });
    this.serial[this.serial.length - 1].s += v; this.newLine = !!nl;
    if (this.serial.length > 500) this.serial.splice(0, 100);
  }
  eeAt(a) { if (a >= 0 && a < 1024) return true; this.warn(`EEPROM address ${a} is outside 0 to 1023.`); return false; }
  eeRead(a) { this.t += 2; return this.eeAt(a) ? this.eeprom[a] : 255; }
  eeWrite(a, v, onlyIfChanged) {
    if (!this.eeAt(a) || (onlyIfChanged && this.eeprom[a] === v)) { this.t += 2; return; }
    this.t += 3400; this.eeprom[a] = v; // a real write takes about 3.4 ms
    if (++this.eeWrites === 200) this.warn('The sketch has written to EEPROM 200 times since the page loaded it. Constant writing wears the chip out.');
  }
  div(a, b, line) { if (b === 0) { this.warn(`Line ${line}: division by zero.`); return -1; } return Math.trunc(a / b); }
  mod(a, b, line) { if (b === 0) { this.warn(`Line ${line}: division by zero.`); return a; } return a % b; }
  idx(i, n, line) { if (i < 0 || i >= n) { this.warn(`Line ${line}: array index ${i} is outside 0 to ${n - 1}.`); return 0; } return i; }
  first(a) { return a; }
  junk(name, line) { return 0; }
  noReturn(n) { this.warn(`Function ${n}() ended without returning a value.`); }
}

// ---------- Behaviour checks ----------
// Events are [ms, pin, level]. on = how long each press lasts, gap = time between presses.
function taps(pin, n, at = 500, on = 100, gap = 100) {
  const e = [];
  for (let i = 0; i < n; i++) e.push([at + i * (on + gap), pin, 1], [at + i * (on + gap) + on, pin, 0]);
  return e;
}
const { inOpen: IO, inClose: IC, outOpen: OO, outClose: OC } = WIRING;
const never = r => (r.runs.length ? `the ${r.runs[0].name} output came on at ${(r.runs[0].a / 1000).toFixed(2)} s` : null);
function starts(pin, by) {
  return r => {
    const x = r.runs.find(k => k.pin === pin);
    if (!x) return 'the roof did not start';
    if (r.runs.some(k => k.pin !== pin)) return 'the opposite output came on';
    return x.a > by ? `it started late, at ${(x.a / 1000).toFixed(2)} s` : null;
  };
}
// Off within 250 ms of the press, and stays off.
const stops = press => r => {
  if (!r.runs.some(k => k.a < press && k.b > press)) return 'the roof was not running when the stop was pressed';
  const last = Math.max(...r.runs.map(k => k.b));
  return last > press + 250 ? `it kept running for ${((last - press) / 1000).toFixed(2)} s after the press` : null;
};
const ends = pin => r => {
  const bad = starts(pin, 1500)(r); if (bad) return bad;
  const d = (r.runs[r.runs.length - 1].b - r.runs[0].a) / 1000;
  return r.on ? 'the roof output was still on at the end' : d > 15.1 ? `it ran for ${d.toFixed(1)} s` : null;
};
// On within 0.7 s of the press, then off within 100 ms of the time it should stop.
const holds = (pin, from, to) => r => {
  const x = r.runs[0];
  if (!x) return 'the roof did not move';
  if (r.runs.length > 1 || x.pin !== pin) return 'the outputs did not come on once, in the right direction';
  if (x.a < from + 300 || x.a > from + 700) return `it started ${((x.a - from) / 1000).toFixed(2)} s after the press`;
  return x.b > to + 100 ? `it stopped ${((x.b - to) / 1000).toFixed(2)} s late` : x.b < to - 100 && to - from < 15000 ? 'it stopped too early' : null;
};
// Hold a button from power-on at time t, for ms.
const setting = (pin, ms, t = 0) => [...(t ? [[t - 1000, 'power', 0], [t - 100, pin, 1], [t, 'power', 1]] : [[0, pin, 1]]), [t + ms, pin, 0]];
const CHECKS = [
  { id: 'idle', name: 'Nothing moves at power-on', events: [], end: 3000, test: never },
  { id: 'one', name: 'One tap does nothing', events: [...taps(IO, 1), ...taps(IC, 1, 3000)], end: 6000, test: never },
  { id: 'two', name: 'Two taps do nothing', events: [...taps(IO, 2), ...taps(IC, 2, 3000)], end: 6000, test: never },
  { id: 'short', name: 'A slow 0.4 s press does nothing', events: [...taps(IO, 1, 500, 400), ...taps(IC, 1, 3000, 400)], end: 6000, test: never },
  { id: 'holdopen', name: 'Holding open moves the roof until released', events: [[500, IO, 1], [4500, IO, 0]], end: 6000, test: holds(OO, 500, 4500) },
  { id: 'holdclose', name: 'Holding close moves the roof until released', events: [[500, IC, 1], [4500, IC, 0]], end: 6000, test: holds(OC, 500, 4500) },
  { id: 'holdthird', name: 'Two taps then a hold stops when released', events: [...taps(IO, 2), [900, IO, 1], [4500, IO, 0]], end: 6000, test: holds(OO, 900, 4500) },
  { id: 'holdboth', name: 'Pressing the other button stops a hold', events: [[500, IO, 1], [3000, IC, 1], [3100, IC, 0], [6000, IO, 0]], end: 7000, test: holds(OO, 500, 3000) },
  { id: 'stuck', name: 'A button stuck down runs for 15 s at most', events: [[500, IO, 1]], end: 40000, test: holds(OO, 500, 16100) },
  { id: 'boot', name: 'A button held down at power-on does nothing', events: [[0, IO, 1]], end: 5000, test: never },
  { id: 'both', name: 'Holding both buttons does nothing', events: [[500, IO, 1], [500, IC, 1], [3000, IO, 0], [4500, IC, 0]], end: 6000, test: never },
  { id: 'mixed', name: 'Alternating open and close taps do nothing', events: [500, 640, 780, 920, 1060].flatMap((t, i) => taps(i % 2 ? IC : IO, 1, t, 70)), end: 3000, test: never },
  { id: 'open', name: 'Three open taps open the roof, for 15 s at most', events: taps(IO, 3), end: 18000, test: ends(OO) },
  { id: 'close', name: 'Three close taps close the roof, for 15 s at most', events: taps(IC, 3), end: 18000, test: ends(OC) },
  { id: 'quick', name: 'Three very quick taps still work (70 ms each)', events: taps(IO, 3, 500, 70, 70), end: 3000, test: starts(OO, 1500) },
  { id: 'stopsame', name: 'Tapping the same button stops it', events: [...taps(IO, 3), ...taps(IO, 1, 5000)], end: 18000, test: stops(5000) },
  { id: 'stopother', name: 'Tapping the other button stops it', events: [...taps(IO, 3), ...taps(IC, 1, 5000)], end: 18000, test: stops(5000) },
  { id: 'holdsame', name: 'Pressing and holding the same button stops it', events: [...taps(IO, 3), [5000, IO, 1], [8000, IO, 0]], end: 18000, test: stops(5000) },
  { id: 'holdother', name: 'Pressing and holding the other button stops it', events: [...taps(IO, 3), [5000, IC, 1], [8000, IC, 0]], end: 18000, test: stops(5000) },
  { id: 'closesame', name: 'While closing, pressing and holding close stops it', events: [...taps(IC, 3), [5000, IC, 1], [8000, IC, 0]], end: 18000, test: stops(5000) },
  { id: 'closeother', name: 'While closing, pressing and holding open stops it', events: [...taps(IC, 3), [5000, IO, 1], [8000, IO, 0]], end: 18000, test: stops(5000) },
  { id: 'stoptap', name: 'A stop press does not count as the first of three taps', events: [...taps(IO, 3), ...taps(IO, 3, 5000)], end: 18000, test: stops(5000) },
  { id: 'stale', name: 'One tap, then two taps a minute later, does nothing', events: [...taps(IO, 1), ...taps(IO, 2, 60000)], end: 62000, test: never },
  { id: 'pace', name: 'Three taps within 0.75 s work', events: taps(IO, 3, 500, 150, 225), end: 3000, test: starts(OO, 1500) },
  { id: 'slow', name: 'Three taps spread over 0.9 s do nothing', events: taps(IO, 3, 500, 150, 300), end: 4000, test: never },
  { id: 'late', name: 'Three quick taps work soon after a stray tap', events: [...taps(IO, 1), ...taps(IO, 3, 1200)], end: 4000, test: starts(OO, 2000) },
  { id: 'again', name: 'Three taps work after an abandoned double tap', events: [...taps(IC, 2), ...taps(IC, 3, 5000)], end: 8000, test: starts(OC, 6000) },
  { id: 'spike', name: 'Three 1 ms electrical spikes do nothing', events: taps(IO, 3, 500, 1, 199), end: 3000, test: never },
  { id: 'cut', name: 'Losing power stops the roof, and it stays stopped', events: [...taps(IO, 3), [5000, 'power', 0], [6000, 'power', 1]], end: 18000, test: stops(5000) },
  { id: 'setoff', name: 'Starting with close held for 5 s turns press and hold off', events: [...setting(IC, 5000), [7000, IO, 1], [10000, IO, 0]], end: 11000, test: never },
  { id: 'keepoff', name: 'It is still off after a restart', events: [...setting(IC, 5000), [6000, 'power', 0], [7000, 'power', 1], [8000, IO, 1], [11000, IO, 0]], end: 12000, test: never },
  { id: 'offtaps', name: 'Three taps still work with press and hold off', events: [...setting(IC, 5000), ...taps(IO, 3, 7000)], end: 10000, test: starts(OO, 8000) },
  { id: 'offthird', name: 'With press and hold off, a long third press does nothing', events: [...setting(IC, 5000), ...taps(IO, 2, 7000), [7400, IO, 1], [10000, IO, 0]], end: 12000, test: never },
  { id: 'seton', name: 'Starting with open held for 5 s turns it back on', events: [...setting(IC, 5000), ...setting(IO, 5000, 7000), [14000, IC, 1], [17000, IC, 0]], end: 18000, test: holds(OC, 14000, 17000) },
  { id: 'setshort', name: 'Starting with close held for 1 s also turns it off', events: [...setting(IC, 1000), [4000, IO, 1], [7000, IO, 0]], end: 8000, test: never },
  { id: 'setspike', name: 'A 0.4 s disturbance at power-on changes nothing', events: [...setting(IC, 400), [4000, IO, 1], [7000, IO, 0]], end: 8000, test: holds(OO, 4000, 7000) },
  { id: 'setlong', name: 'Starting with close held for 12 s changes nothing', events: [...setting(IC, 12000), [14000, IO, 1], [17000, IO, 0]], end: 18000, test: holds(OO, 14000, 17000) },
];
function runCheck(program, c) {
  const sim = new Sim(program);
  sim.schedule(c.events); sim.runTo(c.end * 1000);
  const runs = [], open = {};
  let both = false;
  for (const { t, pin, v } of sim.trace) {
    if (pin !== OO && pin !== OC) continue;
    if (v) { open[pin] = { pin, name: pin === OO ? 'open' : 'close', a: t / 1000, b: c.end }; runs.push(open[pin]); }
    else if (open[pin]) { open[pin].b = t / 1000; delete open[pin]; }
    if (open[OO] && open[OC]) both = true;
  }
  const why = both ? 'both outputs were on at once' : c.test({ runs, on: Object.keys(open).length > 0 });
  return { pass: !why, why, sim, runs };
}

const api = { blankMemory, setting, compile, Sim, SketchError, WIRING, CHECKS, runCheck, taps };
if (typeof module !== 'undefined') module.exports = api; else root.Emulator = api;
})(typeof self !== 'undefined' ? self : this);
