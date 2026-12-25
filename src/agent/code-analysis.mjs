// Static code analysis for files an AI agent has just written (v1.38.0).
//
// Why this exists: `node --check` only proves a file *parses*. The failure that
// broke the v2 game file was a different class: the model deleted declarations
// (`KC`, `KA`, `chain` ...) while code elsewhere still used them. The page then
// died with `ReferenceError` on load, yet the old check printed a green tick.
//
// This module never executes the analysed code. LOCAL_RUN is disabled by
// default for security, and running model-written code inside the server
// process would defeat that. It parses the source with acorn and walks the AST.
//
// It reports, per file:
//   1. names that are used but declared nowhere        -> definite ReferenceError
//   2. top-level functions that are never called       -> "written but never wired in"
//   3. top-level names that vanished vs. the previous version of the file
//   4. comments that defer work ("TODO", "do it later", Thai equivalents)
//
// acorn is loaded dynamically: if it is not installed the analysis is skipped
// (syntax checks still run) instead of crashing the server at start-up.

let acorn = null;
try { acorn = await import('acorn'); } catch { acorn = null; }

export const analysisAvailable = () => acorn !== null;

const MAX_ANALYSIS_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------- known globals
const ES_GLOBALS = new Set(('Object Function Array Number parseFloat parseInt Infinity NaN undefined Boolean String Symbol Date Promise RegExp '
  + 'Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError globalThis JSON Math Intl ArrayBuffer Atomics '
  + 'Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array Float16Array Float32Array Float64Array Uint8ClampedArray BigUint64Array '
  + 'BigInt64Array DataView Map BigInt Set WeakMap WeakSet Proxy Reflect FinalizationRegistry WeakRef decodeURI decodeURIComponent encodeURI '
  + 'encodeURIComponent escape unescape eval isFinite isNaN console SharedArrayBuffer WebAssembly Iterator arguments').split(/\s+/));

const BROWSER_GLOBALS = new Set(('window self document navigator location history screen localStorage sessionStorage indexedDB performance '
  + 'devicePixelRatio innerWidth innerHeight outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset screenX screenY screenLeft screenTop '
  + 'setTimeout clearTimeout setInterval clearInterval requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback '
  + 'queueMicrotask structuredClone fetch Request Response Headers FormData URL URLSearchParams AbortController AbortSignal Blob File FileReader '
  + 'FileList XMLHttpRequest WebSocket EventSource Worker SharedWorker MessageChannel MessagePort BroadcastChannel Image Audio Option '
  + 'AudioContext webkitAudioContext OfflineAudioContext AudioBuffer AudioParam MediaRecorder MediaStream speechSynthesis '
  + 'SpeechSynthesisUtterance SpeechRecognition webkitSpeechRecognition alert confirm prompt open close print atob btoa getComputedStyle '
  + 'matchMedia addEventListener removeEventListener dispatchEvent postMessage focus blur scrollTo scrollBy scroll getSelection crypto '
  + 'TextEncoder TextDecoder Event CustomEvent Node Element Document DocumentFragment Range Selection NodeList HTMLCollection DOMRect DOMPoint '
  + 'DOMMatrix DOMMatrixReadOnly DOMParser XMLSerializer DOMException MutationObserver ResizeObserver IntersectionObserver PerformanceObserver '
  + 'Notification Gamepad CanvasRenderingContext2D CanvasGradient CanvasPattern Path2D ImageData ImageBitmap createImageBitmap OffscreenCanvas '
  + 'WebGLRenderingContext WebGL2RenderingContext customElements ShadowRoot visualViewport name status length frames parent top opener closed '
  + 'event origin isSecureContext caches scheduler reportError CSS Touch TouchList Storage Screen Location History Navigator Window '
  + 'ReadableStream WritableStream TransformStream CompressionStream DecompressionStream Intl Lock LockManager Clipboard ClipboardItem '
  + 'EventTarget Text Comment Attr Plugin MimeType Permissions').split(/\s+/));

const NODE_GLOBALS = new Set(('process require module exports __dirname __filename Buffer global setImmediate clearImmediate').split(/\s+/));

// Web-API class families: too many to enumerate, and false alarms are costly.
const BROWSER_NAME_PATTERNS = [
  /^HTML\w*Element$/, /^SVG\w*$/, /^CSS\w*$/, /^DOM\w+$/, /^WebGL\w*$/, /^Audio\w*$/, /^Media\w*$/, /^RTC\w*$/, /^IDB\w*$/, /^XR\w*$/, /^GPU\w*$/,
  /^\w+Event$/, /^\w+Observer$/, /^\w+Element$/, /^\w+Error$/, /^on[a-z]+$/, /^webkit[A-Z]\w*$/, /^moz[A-Z]\w*$/, /^\w+Node$/, /^\w+Context(?:2D)?$/
];

function isKnownGlobal(name) {
  return ES_GLOBALS.has(name) || BROWSER_GLOBALS.has(name) || NODE_GLOBALS.has(name) || BROWSER_NAME_PATTERNS.some(re => re.test(name));
}

// ---------------------------------------------------------------- scope model
class Scope {
  constructor(parent) { this.parent = parent; this.names = new Map(); }
  declare(name, kind, extra) {
    if (!this.names.has(name)) this.names.set(name, { name, kind, refs: 0, externalRefs: 0, fnNode: null, exported: false, ...extra });
    return this.names.get(name);
  }
}

function parseSource(source, preferModule) {
  const attempt = isModule => acorn.parse(source, {
    ecmaVersion: 'latest', sourceType: isModule ? 'module' : 'script', locations: true,
    allowReturnOutsideFunction: true, allowAwaitOutsideFunction: isModule, allowHashBang: true
  });
  try { return { ast: attempt(preferModule), module: preferModule }; }
  catch (first) {
    try { return { ast: attempt(!preferModule), module: !preferModule }; }
    catch { return { ast: null, error: first }; }
  }
}

function isFunctionNode(n) { return !!n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'); }

// Analyse one program (one <script>, or one .js file). Returns the global scope,
// references that no scope in the program could resolve, and bookkeeping.
function analyzeProgram(ast, lineOffset = 0) {
  const refs = [], assigns = [];
  const windowProps = new Set(), windowAssigned = new Set();
  let dynamic = false;
  const isWindowObj = n => n?.type === 'Identifier' && /^(?:window|self|globalThis)$/.test(n.name);
  const fnStack = [];
  const globalScope = new Scope(null);

  const lineOf = node => (node.loc?.start.line || 1) + lineOffset;

  function declarePattern(pattern, scope, kind, extra) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier': scope.declare(pattern.name, kind, { line: lineOf(pattern), ...extra }); break;
      case 'ObjectPattern': for (const p of pattern.properties) declarePattern(p.type === 'RestElement' ? p.argument : p.value, scope, kind, extra); break;
      case 'ArrayPattern': for (const e of pattern.elements) declarePattern(e, scope, kind, extra); break;
      case 'AssignmentPattern': declarePattern(pattern.left, scope, kind, extra); break;
      case 'RestElement': declarePattern(pattern.argument, scope, kind, extra); break;
      default: break;
    }
  }
  function declareVarDeclaration(decl, scope, exported) {
    for (const d of decl.declarations) {
      const extra = { exported: !!exported };
      if (d.id.type === 'Identifier' && isFunctionNode(d.init)) extra.fnNode = d.init;
      declarePattern(d.id, scope, decl.kind === 'var' ? 'var' : decl.kind, extra);
      if (extra.fnNode) { const b = scope.names.get(d.id.name); if (b) { b.isFunction = true; b.fnNode = extra.fnNode; } }
    }
  }
  // var + function declarations are hoisted to the enclosing function scope
  function hoist(node, fnScope, top) {
    if (!node) return;
    if (Array.isArray(node)) { for (const n of node) hoist(n, fnScope, top); return; }
    switch (node.type) {
      case 'VariableDeclaration': if (node.kind === 'var') declareVarDeclaration(node, fnScope, false); break;
      case 'FunctionDeclaration': if (!top && node.id) fnScope.declare(node.id.name, 'function', { fnNode: node, isFunction: true, line: lineOf(node) }); break;
      case 'IfStatement': hoist(node.consequent, fnScope); hoist(node.alternate, fnScope); break;
      case 'ForStatement': hoist(node.init, fnScope); hoist(node.body, fnScope); break;
      case 'ForInStatement': case 'ForOfStatement': hoist(node.left, fnScope); hoist(node.body, fnScope); break;
      case 'WhileStatement': case 'DoWhileStatement': case 'LabeledStatement': case 'WithStatement': hoist(node.body, fnScope); break;
      case 'TryStatement': hoist(node.block, fnScope); if (node.handler) hoist(node.handler.body, fnScope); hoist(node.finalizer, fnScope); break;
      case 'SwitchStatement': for (const c of node.cases) hoist(c.consequent, fnScope); break;
      case 'BlockStatement': hoist(node.body, fnScope); break;
      case 'ExportNamedDeclaration': case 'ExportDefaultDeclaration': hoist(node.declaration, fnScope, top); break;
      default: break;
    }
  }
  // let / const / class / function / import declared directly in a statement list
  function declareLexical(stmts, scope) {
    for (const s of stmts) {
      let node = s, exported = false;
      if (s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration') { node = s.declaration; exported = true; }
      if (!node) continue;
      switch (node.type) {
        case 'VariableDeclaration': if (node.kind !== 'var') declareVarDeclaration(node, scope, exported); else if (exported) declareVarDeclaration(node, scope, true); break;
        case 'FunctionDeclaration': if (node.id) scope.declare(node.id.name, 'function', { fnNode: node, isFunction: true, exported, line: lineOf(node) }); break;
        case 'ClassDeclaration': if (node.id) scope.declare(node.id.name, 'class', { exported, line: lineOf(node) }); break;
        default: break;
      }
      if (s.type === 'ImportDeclaration') for (const sp of s.specifiers) scope.declare(sp.local.name, 'import', { line: lineOf(sp) });
    }
  }
  function visitPatternDefaults(p, scope) {
    if (!p) return;
    switch (p.type) {
      case 'ObjectPattern': for (const prop of p.properties) { if (prop.type === 'RestElement') visitPatternDefaults(prop.argument, scope); else { if (prop.computed) visit(prop.key, scope); visitPatternDefaults(prop.value, scope); } } break;
      case 'ArrayPattern': for (const e of p.elements) visitPatternDefaults(e, scope); break;
      case 'AssignmentPattern': visitPatternDefaults(p.left, scope); visit(p.right, scope); break;
      case 'RestElement': visitPatternDefaults(p.argument, scope); break;
      default: break;
    }
  }
  function assignTarget(t, scope) {
    if (!t) return;
    switch (t.type) {
      case 'Identifier': assigns.push({ name: t.name, scope }); break;
      case 'ObjectPattern': for (const prop of t.properties) { if (prop.type === 'RestElement') assignTarget(prop.argument, scope); else { if (prop.computed) visit(prop.key, scope); assignTarget(prop.value, scope); } } break;
      case 'ArrayPattern': for (const e of t.elements) assignTarget(e, scope); break;
      case 'AssignmentPattern': assignTarget(t.left, scope); visit(t.right, scope); break;
      case 'RestElement': assignTarget(t.argument, scope); break;
      default:
        // window.foo = ... defines a global `foo`; window[someVar] = ... can define anything
        if (t.type === 'MemberExpression' && isWindowObj(t.object)) {
          if (!t.computed && t.property.type === 'Identifier') windowAssigned.add(t.property.name);
          else if (t.computed && t.property.type === 'Literal' && typeof t.property.value === 'string') windowAssigned.add(t.property.value);
          else dynamic = true;
        }
        visit(t, scope);
    }
  }
  function visitFunction(node, scope) {
    const fnScope = new Scope(scope);
    if (node.type === 'FunctionExpression' && node.id) fnScope.declare(node.id.name, 'fname');
    if (node.type !== 'ArrowFunctionExpression') fnScope.declare('arguments', 'arguments');
    for (const p of node.params) declarePattern(p, fnScope, 'param');
    fnStack.push(node);
    for (const p of node.params) visitPatternDefaults(p, fnScope);
    if (node.body.type === 'BlockStatement') {
      hoist(node.body.body, fnScope, true);
      declareLexical(node.body.body, fnScope);
      for (const s of node.body.body) visit(s, fnScope);
    } else visit(node.body, fnScope);
    fnStack.pop();
  }
  function visitClass(node, scope) {
    let cs = scope;
    if (node.type === 'ClassExpression' && node.id) { cs = new Scope(scope); cs.declare(node.id.name, 'class'); }
    if (node.superClass) visit(node.superClass, cs);
    for (const m of node.body.body) {
      if (m.type === 'StaticBlock') {
        const sb = new Scope(cs); hoist(m.body, sb, true); declareLexical(m.body, sb); fnStack.push(m); for (const s of m.body) visit(s, sb); fnStack.pop();
      } else {
        if (m.computed) visit(m.key, cs);
        if (m.value) {
          if (m.type === 'PropertyDefinition') { const fs = new Scope(cs); fnStack.push(m); visit(m.value, fs); fnStack.pop(); } else visit(m.value, cs);
        }
      }
    }
  }
  function visit(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Identifier': refs.push({ name: node.name, line: lineOf(node), scope, fns: fnStack.slice() }); return;
      case 'Literal': case 'ThisExpression': case 'Super': case 'EmptyStatement': case 'DebuggerStatement': case 'TemplateElement':
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': case 'ImportDeclaration': case 'ExportAllDeclaration': case 'PrivateIdentifier': return;
      case 'MemberExpression': {
        visit(node.object, scope);
        if (node.computed) visit(node.property, scope);
        if (node.object.type === 'Identifier' && /^(?:window|self|globalThis|top|parent)$/.test(node.object.name)) {
          if (!node.computed && node.property.type === 'Identifier') windowProps.add(node.property.name);
          else if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') windowProps.add(node.property.value);
        }
        return;
      }
      case 'Property': if (node.computed) visit(node.key, scope); visit(node.value, scope); return;
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': visitFunction(node, scope); return;
      case 'ClassDeclaration': case 'ClassExpression': visitClass(node, scope); return;
      case 'BlockStatement': { const bs = new Scope(scope); declareLexical(node.body, bs); for (const s of node.body) visit(s, bs); return; }
      case 'ForStatement': {
        const fs = new Scope(scope);
        if (node.init?.type === 'VariableDeclaration') { if (node.init.kind !== 'var') declareVarDeclaration(node.init, fs, false); for (const d of node.init.declarations) { visitPatternDefaults(d.id, fs); visit(d.init, fs); } }
        else visit(node.init, fs);
        visit(node.test, fs); visit(node.update, fs); visit(node.body, fs); return;
      }
      case 'ForInStatement': case 'ForOfStatement': {
        const fs = new Scope(scope);
        if (node.left.type === 'VariableDeclaration') { if (node.left.kind !== 'var') declareVarDeclaration(node.left, fs, false); for (const d of node.left.declarations) visitPatternDefaults(d.id, fs); }
        else assignTarget(node.left, fs);
        visit(node.right, fs); visit(node.body, fs); return;
      }
      case 'CatchClause': { const cs = new Scope(scope); declarePattern(node.param, cs, 'catch'); visitPatternDefaults(node.param, cs); visit(node.body, cs); return; }
      case 'SwitchStatement': {
        visit(node.discriminant, scope);
        const ss = new Scope(scope); declareLexical(node.cases.flatMap(c => c.consequent), ss);
        for (const c of node.cases) { visit(c.test, ss); for (const s of c.consequent) visit(s, ss); }
        return;
      }
      case 'VariableDeclaration': for (const d of node.declarations) { visitPatternDefaults(d.id, scope); visit(d.init, scope); } return;
      case 'AssignmentExpression': if (node.operator === '=') assignTarget(node.left, scope); else visit(node.left, scope); visit(node.right, scope); return;
      case 'UnaryExpression': if (node.operator === 'typeof' && node.argument.type === 'Identifier') return; visit(node.argument, scope); return;
      case 'LabeledStatement': visit(node.body, scope); return;
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'eval') dynamic = true;
        else if (node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Object'
          && node.callee.property.type === 'Identifier' && /^(?:assign|defineProperty|defineProperties)$/.test(node.callee.property.name) && isWindowObj(node.arguments[0])) dynamic = true;
        break;
      case 'WithStatement': dynamic = true; break;
      case 'ExportNamedDeclaration': if (node.declaration) visit(node.declaration, scope); else if (!node.source) for (const sp of node.specifiers) visit(sp.local, scope); return;
      case 'ExportDefaultDeclaration': visit(node.declaration, scope); return;
      default: break;
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') visit(c, scope); }
      else if (v && typeof v.type === 'string') visit(v, scope);
    }
  }

  hoist(ast.body, globalScope, true);
  declareLexical(ast.body, globalScope);
  for (const s of ast.body) visit(s, globalScope);

  const unresolved = [], implicit = new Set();
  for (const r of refs) {
    let s = r.scope, b = null;
    while (s) { b = s.names.get(r.name); if (b) break; s = s.parent; }
    if (b) { b.refs++; if (!b.fnNode || !r.fns.includes(b.fnNode)) b.externalRefs++; } else unresolved.push(r);
  }
  for (const a of assigns) {
    let s = a.scope, found = false;
    while (s) { if (s.names.has(a.name)) { found = true; break; } s = s.parent; }
    if (!found) implicit.add(a.name);
  }
  for (const n of windowAssigned) implicit.add(n);
  return { globals: globalScope.names, unresolved, implicit, windowProps, dynamic };
}

// ---------------------------------------------------------------- HTML extraction
const decodeEntities = s => s.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const JS_SCRIPT_TYPE = /^(?:|module|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript)$/i;

function extractHtml(html) {
  const scripts = []; let external = false;
  const stripped = [];
  let last = 0;
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    stripped.push(html.slice(last, m.index));
    last = m.index + m[0].length;
    const attrs = m[1];
    if (/\bsrc\s*=/.test(attrs)) { external = true; continue; }
    const type = (attrs.match(/\btype\s*=\s*["']?([^\s"'>]+)/i)?.[1] || '').toLowerCase();
    if (!JS_SCRIPT_TYPE.test(type) || !m[2].trim()) continue;
    const contentStart = m.index + m[0].indexOf('>') + 1;
    scripts.push({ source: m[2], module: type === 'module', lineOffset: html.slice(0, contentStart).split('\n').length - 1 });
  }
  stripped.push(html.slice(last));
  const markup = stripped.join('\n');
  const ids = new Set();
  for (const m of markup.matchAll(/\b(?:id|name)\s*=\s*["']([^"']+)["']/gi)) if (/^[A-Za-z_$][\w$]*$/.test(m[1])) ids.add(m[1]);
  const handlers = [];
  for (const m of markup.matchAll(/\son[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) handlers.push({ code: decodeEntities(m[1] ?? m[2] ?? ''), line: markup.slice(0, m.index).split('\n').length });
  // handlers built inside JS strings (innerHTML templates): only count them as *usage*
  const templateUsed = new Set();
  for (const s of scripts) for (const m of s.source.matchAll(/\bon[a-z]+\s*=\s*\\?["']([^"'\\]*)/gi)) for (const c of m[1].matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) templateUsed.add(c[1]);
  return { scripts, external, ids, handlers, templateUsed };
}

// ---------------------------------------------------------------- file-level model
const looksEsm = src => /^[ \t]*(?:import[ \t]+[\w{*'"]|export[ \t]+(?:default|const|let|var|function|class|async|\{|\*))/m.test(src);

export function analyzeFile(rel, text) {
  if (!acorn || typeof text !== 'string' || text.length > MAX_ANALYSIS_BYTES) return null;
  const isHtml = /\.html?$/i.test(rel);
  const model = { rel, isHtml, programs: [], handlerPrograms: [], external: false, ids: new Set(), templateUsed: new Set(), parseFailed: false };
  if (isHtml) {
    const x = extractHtml(text);
    model.external = x.external; model.ids = x.ids; model.templateUsed = x.templateUsed;
    for (const s of x.scripts) {
      const parsed = parseSource(s.source, s.module);
      if (!parsed.ast) { model.parseFailed = true; continue; }
      model.programs.push({ ...analyzeProgram(parsed.ast, s.lineOffset), module: parsed.module });
    }
    for (const h of x.handlers) {
      const parsed = parseSource(`(function(event){\n${h.code}\n})`, false);
      if (!parsed.ast) continue;
      const prog = analyzeProgram(parsed.ast, h.line - 2);
      model.handlerPrograms.push(prog);
    }
  } else {
    const parsed = parseSource(text, looksEsm(text));
    if (!parsed.ast) return { ...model, parseFailed: true };
    model.programs.push({ ...analyzeProgram(parsed.ast, 0), module: parsed.module });
  }
  // global namespace shared by all classic scripts of the page
  model.classicGlobals = new Set();
  model.implicit = new Set();
  model.windowProps = new Set();
  model.usedNames = new Set();
  model.dynamic = false;
  for (const p of model.programs) {
    if (!p.module || !isHtml) for (const n of p.globals.keys()) model.classicGlobals.add(n);
    for (const n of p.implicit) model.implicit.add(n);
    for (const n of p.windowProps) model.windowProps.add(n);
    if (p.dynamic) model.dynamic = true;
  }
  // names referenced by programs/handlers but declared in another <script>
  const allPrograms = [...model.programs, ...model.handlerPrograms];
  for (const p of allPrograms) {
    for (const r of p.unresolved) {
      model.usedNames.add(r.name);
      for (const q of model.programs) {
        if (q === p) continue;
        const b = q.globals.get(r.name);
        if (b && !(q.module && isHtml)) { b.refs++; b.externalRefs++; }
      }
    }
  }
  for (const n of model.windowProps) model.usedNames.add(n);
  for (const n of model.templateUsed) model.usedNames.add(n);
  // top-level names declared by this file (for before/after comparison)
  model.topLevel = new Set();
  for (const p of model.programs) for (const [n, b] of p.globals) if (b.kind !== 'arguments' && b.kind !== 'fname') model.topLevel.add(n);
  return model;
}

function undefinedNames(model) {
  if (!model || model.dynamic) return [];
  const known = n => isKnownGlobal(n) || model.classicGlobals.has(n) || model.implicit.has(n) || model.ids.has(n) || n === 'event';
  const out = new Map();
  const consider = (p, allowModuleLocal) => {
    for (const r of p.unresolved) {
      if (known(r.name) || (allowModuleLocal && p.globals.has(r.name))) continue;
      const e = out.get(r.name) || { name: r.name, lines: [] };
      e.lines.push(r.line); out.set(r.name, e);
    }
  };
  for (const p of model.programs) consider(p, true);
  for (const p of model.handlerPrograms) consider(p, false);
  return [...out.values()].sort((a, b) => a.lines[0] - b.lines[0]);
}

function unusedFunctions(model, prev) {
  if (!model || model.dynamic) return [];
  const out = [];
  for (const p of model.programs) {
    for (const [name, b] of p.globals) {
      if (!b.isFunction || b.exported || name.startsWith('_')) continue;
      if (prev?.topLevel?.has(name)) continue; // only newly added functions: older ones were reported when they were added
      if (b.externalRefs > 0 || model.usedNames.has(name) || model.windowProps.has(name)) continue;
      if (/\.(?:test|spec)\.[^.]+$/i.test(model.rel) || /(^|\/)(?:test|tests|__tests__)\//i.test(model.rel)) continue;
      out.push({ name, line: b.line || 0 });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------- comments that defer work
const DEFER_RE = /(?:\/\/|\/\*|^\s*\*|<!--|(?:^|\s)#\s).*?(?:\b(?:TODO|FIXME|XXX|HACK|placeholder|stubbed?|not\s+(?:yet\s+)?implemented|unimplemented|implement\s+later|do\s+(?:this\s+)?later|for\s+now|simplified|temporary)\b|ทีหลัง|ภายหลัง|ไว้ก่อน|ยังไม่(?:ได้)?(?:ทำ|เสร็จ|ใส่)|เวลาไม่พอ|เดี๋ยว(?:ค่อย)?ทำ|ค่อยทำ|ค่อย(?:ใส่|เพิ่ม)|จะทำ(?:ต่อ|เพิ่ม|ภายหลัง))/i;
const DEFER_FILE_RE = /\.(?:m?js|cjs|jsx|tsx?|html?|css|py)$/i;

export function deferralComments(rel, newText, oldText) {
  if (!DEFER_FILE_RE.test(rel) || typeof newText !== 'string') return [];
  const seen = new Map();
  if (typeof oldText === 'string') for (const l of oldText.split('\n')) seen.set(l.trim(), (seen.get(l.trim()) || 0) + 1);
  const hits = [];
  newText.split('\n').forEach((line, i) => {
    const t = line.trim();
    if (!t || t.length > 400) return;
    if (seen.get(t) > 0) { seen.set(t, seen.get(t) - 1); return; }
    if (DEFER_RE.test(line)) hits.push({ line: i + 1, text: t.slice(0, 90) });
  });
  return hits;
}

// ---------------------------------------------------------------- report
const fmtLines = lines => {
  const shown = lines.slice(0, 3).join(', ');
  return lines.length > 3 ? `${shown} +${lines.length - 3}` : shown;
};
const fmtBytes = n => n.toLocaleString('en-US');

/**
 * Compare the file the model just wrote with its previous version and return
 * human/model-readable findings. level '✗' = certain defect, '⚠' = needs a look.
 * `how` is 'content' when the whole file was resent, 'edits' otherwise.
 */
export function reviewWrittenFile(rel, newText, oldText, how = 'edits') {
  const findings = [];
  const analyze = analysisAvailable() && /\.(?:html?|m?js|cjs)$/i.test(rel);
  const model = analyze ? analyzeFile(rel, newText) : null;
  const prev = analyze && typeof oldText === 'string' ? analyzeFile(rel, oldText) : null;

  if (model && !model.parseFailed) {
    const missing = undefinedNames(model);
    if (missing.length) {
      const wasDeclared = m => !!prev && prev.topLevel.has(m.name);
      const hard = missing.filter(m => wasDeclared(m) || !model.external);
      const soft = missing.filter(m => !hard.includes(m));
      const describe = m => `\`${m.name}\` (บรรทัด ${fmtLines(m.lines)}${wasDeclared(m) ? ' — เวอร์ชันก่อนหน้ามี แต่ถูกลบโดยไม่ได้เขียนทดแทน' : ''})`;
      if (hard.length) findings.push({ level: '✗', text: `${rel}: ใช้ชื่อที่ไม่มีการประกาศในโค้ด → จะเกิด ReferenceError ตอนรันจริง (ปุ่ม/ตัวละคร/ลูปหลักอาจหยุดทำงานทั้งหมด): ${hard.slice(0, 8).map(describe).join(', ')}${hard.length > 8 ? ` และอีก ${hard.length - 8} ชื่อ` : ''} — คืนค่าการประกาศหรือแก้จุดที่เรียกใช้ก่อนจบงาน` });
      if (soft.length) findings.push({ level: '⚠', text: `${rel}: ชื่อที่ไม่พบในไฟล์ (หน้านี้โหลดสคริปต์ภายนอก จึงอาจมาจากไลบรารี — ถ้าไม่ใช่ให้แก้): ${soft.slice(0, 8).map(describe).join(', ')}` });
    }
    if (prev && !prev.parseFailed) {
      const removed = [...prev.topLevel].filter(n => !model.topLevel.has(n));
      const stillUsed = new Set(missing.map(m => m.name));
      const silent = removed.filter(n => !stillUsed.has(n));
      if (silent.length >= 3 || (silent.length && typeof oldText === 'string' && newText.length < oldText.length * 0.7)) {
        findings.push({ level: '⚠', text: `${rel}: ชื่อระดับบนสุดที่หายไปจากเวอร์ชันก่อนหน้า ${silent.length} รายการ: ${silent.slice(0, 10).join(', ')}${silent.length > 10 ? ' ...' : ''} — ยืนยันว่าตั้งใจลบ และฟีเจอร์ที่เคยใช้ชื่อเหล่านี้ยังทำงานครบ` });
      }
    }
    const unused = unusedFunctions(model, prev);
    if (unused.length) findings.push({ level: '⚠', text: `${rel}: ฟังก์ชันที่เขียนเพิ่มแต่ไม่มีที่ไหนเรียกใช้ (โค้ดตายที่ไม่ได้ต่อเข้ากับลูปหลัก/ปุ่ม/อีเวนต์): ${unused.slice(0, 8).map(u => `${u.name}${u.line ? ` (บรรทัด ${u.line})` : ''}`).join(', ')} — ต่อสายให้ใช้งานจริงหรือลบทิ้ง และห้ามรายงานว่าฟีเจอร์นั้นเสร็จถ้ายังไม่ถูกเรียก` });
  }

  if (typeof oldText === 'string' && oldText.length >= 2000 && newText.length < oldText.length * 0.7) {
    findings.push({ level: '⚠', text: `${rel}: ไฟล์หดจาก ${fmtBytes(Buffer.byteLength(oldText))} เหลือ ${fmtBytes(Buffer.byteLength(newText))} bytes (-${Math.round((1 - newText.length / oldText.length) * 100)}%) — ตรวจว่าไม่ได้ลบโค้ดเดิมที่ยังต้องใช้` });
  }
  if (how === 'content' && typeof oldText === 'string' && Buffer.byteLength(oldText) >= 8000) {
    findings.push({ level: '⚠', text: `${rel}: เขียนทับทั้งไฟล์เดิม (${fmtBytes(Buffer.byteLength(oldText))} bytes) ด้วย content — ครั้งต่อไปใช้ edits แก้เฉพาะจุดเพื่อไม่ให้ของเดิมหายโดยไม่ตั้งใจ` });
  }
  const deferred = deferralComments(rel, newText, oldText);
  if (deferred.length) {
    findings.push({ level: '⚠', text: `${rel}: มีคอมเมนต์ที่เลื่อนงานไว้ทีหลัง ${deferred.length} จุด (${deferred.slice(0, 4).map(d => `บรรทัด ${d.line}: ${d.text}`).join(' | ')}) — ถ้าเป็นส่วนที่ผู้ใช้ขอ ให้ทำจริงตอนนี้ หรือรายงานตรง ๆ ว่ายังไม่ได้ทำ ห้ามบอกว่าเสร็จสมบูรณ์` });
  }
  return findings;
}
