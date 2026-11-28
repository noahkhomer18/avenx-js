/**
 * @file table.js
 * @description Emits a component's compiled expressions as module source.
 *
 * ## Shape, and why it is keyed by source
 *
 * ```js
 * Counter.__axExprs = {
 *   "count": (scope) => axGet(scope, "count"),
 *   "item.qty": (scope) => axRead(axGet(scope, "item"), "qty", false),
 * };
 * ```
 *
 * Keying by the original source text rather than by an index is what lets every
 * evaluation site take the compiled path at once. The render program addresses
 * its bindings by index and could have used one; the list manager, the defer
 * manager and computed declarations all arrive holding *text*, read from a DOM
 * attribute or a declaration. One table keyed by that text serves all of them,
 * so no call site had to learn a new calling convention in order to stop being
 * interpreted.
 *
 * The cost is the key: a component's expression sources are in the bundle
 * twice, once as a key and once as compiled code. That is paid back many times
 * over by not shipping a parser and an interpreter, and it is temporary — once
 * every evaluation site addresses bindings by index, the keys go.
 *
 * ## What is not in the table
 *
 * An expression the generator refuses. Refusals are returned to the caller
 * rather than swallowed, because the two reasons are very different. A security
 * refusal (naming `window`, writing `__proto__`) must fail the build, while an
 * expression merely outside the supported language should leave the entry
 * absent and let the existing runtime path handle it.
 * @module lib/compiler/codegen/table
 */

import {
  compileExpressionToSource,
  compileStatementsToSource,
  ExpressionCodegenError,
} from './expression.js';
import { compileActionToSource } from './actions.js';
import { parse } from '../parser/js/parser.js';

/**
 * Security refusals that must fail the build rather than fall back.
 *
 * An expression outside the supported language is a capability gap and falls
 * back. An expression that names a restricted global or touches a forbidden key
 * is a mistake in the application, and letting it fall back would mean the
 * developer learns about it from a runtime sandbox violation instead of from
 * the build.
 * @type {RegExp}
 */
const SECURITY_REFUSAL = /blocked for security reasons|restricted global|constructs code from a string/i;

/**
 * Compiles an ordered list of sources into a positional array literal.
 *
 * The render program addresses expressions by index, so its table is an array
 * and every slot must be filled: a hole would be a binding the runtime cannot
 * evaluate and cannot name, because the source is not in the bundle. So this
 * refuses the whole table rather than emitting a sparse one, and the caller
 * keeps the component on the legacy path -- the same compile-or-refuse rule the
 * program itself follows.
 * @param {string} className - The component class name.
 * @param {string} staticName - The static to assign, e.g. `__axProgramExprs`.
 * @param {string[]} sources - The sources, in index order.
 * @param {function(string): string} generate - The generator to apply.
 * @returns {{source: string, failure: {source: string, reason: string}|null}}
 *   The emitted assignment, or the first source that would not compile.
 */
function buildIndexedTable(className, staticName, sources, generate) {
  if (!sources || sources.length === 0) {
    return { source: '', failure: null };
  }

  const entries = [];
  for (const source of sources) {
    try {
      entries.push(`  ${generate(source)}`);
    } catch (error) {
      if (!(error instanceof ExpressionCodegenError)) {
        throw error;
      }
      return { source: '', failure: { source, reason: error.message } };
    }
  }

  return { source: `${className}.${staticName} = [\n${entries.join(',\n')}\n];`, failure: null };
}

/**
 * Compiles a render program's expression and statement tables.
 *
 * Separate from {@link buildExpressionTable} because the two have different
 * failure modes. A source-keyed entry that does not compile leaves the runtime
 * to interpret the source it still has; an indexed entry that does not compile
 * leaves nothing behind, so the program cannot ship.
 * @param {string} className - The component class name.
 * @param {string[]} expressions - Expression sources, in index order.
 * @param {string[]} statements - Statement sources, in index order.
 * @returns {{source: string, failure: {source: string, reason: string}|null}}
 *   The emitted assignments, or the first source that would not compile.
 */
export function buildProgramTables(className, expressions, statements) {
  const exprs = buildIndexedTable(className, '__axProgramExprs', expressions, compileExpressionToSource);
  if (exprs.failure) return { source: '', failure: exprs.failure };

  const stmts = buildIndexedTable(className, '__axProgramStmts', statements, generateBody);
  if (stmts.failure) return { source: '', failure: stmts.failure };

  const parts = [exprs.source, stmts.source].filter(Boolean);
  return { source: parts.length > 0 ? `\n${parts.join('\n')}\n` : '', failure: null };
}

/**
 * Reads the action name from a handler statement that is one call to it.
 *
 * A statement the runtime can label with an action name is exactly one
 * expression statement whose expression is a call to either a bare identifier
 * or `this.<name>`, and whose callee is a declared action. Anything else --
 * a property call, a sequence, an assignment, more than one statement -- has
 * no single action to name.
 * @param {string} source - The handler statement source.
 * @param {Set<string>} actions - The component's declared action names.
 * @returns {string|null} The action name, or null when the statement is not one.
 */
function actionCallName(source, actions) {
  if (typeof source !== 'string') return null;

  let program;
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      strict: true,
      allowAwaitOutsideFunction: true,
    });
  } catch {
    return null;
  }

  if (program.body.length !== 1) return null;
  const statement = program.body[0];
  if (statement.type !== 'ExpressionStatement') return null;

  const expression = statement.expression;
  if (!expression || expression.type !== 'CallExpression') return null;

  const callee = expression.callee;
  if (callee.type === 'Identifier') {
    return actions.has(callee.name) ? callee.name : null;
  }
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'ThisExpression' &&
    callee.property.type === 'Identifier' &&
    actions.has(callee.property.name)
  ) {
    return callee.property.name;
  }
  return null;
}

/**
 * Names the action each compiled handler statement calls, for production.
 *
 * A development build ships the statement sources themselves, which is more
 * informative than a name, so this table is only for the production build that
 * leaves the sources out. It holds one entry per statement index: the action
 * name when that statement is a single call to a declared action, otherwise
 * null. The table is omitted entirely when no statement names an action, so a
 * component whose handlers are all inline expressions adds nothing.
 * @param {string[]} statements - Handler statement sources, in index order.
 * @param {Object<string, string>|Set<string>} actions - Declared action names.
 * @returns {Array<string|null>|null} The names, or null when none is an action.
 */
export function buildProgramStmtNames(statements, actions) {
  if (!Array.isArray(statements) || statements.length === 0) return null;

  const actionNames = actions instanceof Set ? actions : new Set(Object.keys(actions || {}));
  if (actionNames.size === 0) return null;

  const names = statements.map((source) => actionCallName(source, actionNames));
  return names.some((name) => name !== null) ? names : null;
}

/**
 * @typedef {object} CompiledTable
 * @property {string} source - The `Name.__axExprs = {...}` statements, or ''.
 * @property {number} compiled - How many sources compiled.
 * @property {number} skipped - How many were left to the runtime.
 * @property {Array<{source: string, reason: string}>} refusals - Security refusals.
 * @property {Array<{source: string, reason: string}>} gaps - Language gaps.
 * @property {Set<string>} [compiledActions] - Action names that compiled.
 * @property {Set<string>} [compiledResources] - Resource names that compiled.
 */

/**
 * Compiles a set of sources into table entries.
 * @param {string[]} sources - The expression or statement sources.
 * @param {function(string): string} generate - The generator to apply.
 * @param {object} accumulator - Collects refusals and gaps.
 * @returns {string[]} Entry source lines.
 */
function buildEntries(sources, generate, accumulator) {
  const entries = [];
  for (const source of sources) {
    try {
      entries.push(`  ${JSON.stringify(source)}: ${generate(source)}`);
    } catch (error) {
      if (!(error instanceof ExpressionCodegenError)) {
        throw error;
      }
      const record = { source, reason: error.message };
      if (SECURITY_REFUSAL.test(error.message)) {
        accumulator.refusals.push(record);
      } else {
        accumulator.gaps.push(record);
      }
    }
  }
  return entries;
}

/**
 * Compiles a set of named bodies into table entries.
 *
 * Actions and resources are addressed by name at run time, not by source, so
 * they get their own table. Keying by name is what allows a production build to
 * leave the body text out of the bundle entirely: nothing has to match a string
 * in order to find the implementation.
 * @param {Object<string, string>} bodies - Sources keyed by name.
 * @param {object} accumulator - Collects refusals and gaps.
 * @param {{ambient?: boolean}} [options] - Compilation options for each body.
 * @returns {{entries: string[], compiledNames: Set<string>}} Entry lines and what compiled.
 */
function buildNamedEntries(bodies, accumulator, options = {}) {
  const entries = [];
  const compiledNames = new Set();
  for (const [name, source] of Object.entries(bodies || {})) {
    if (typeof source !== 'string' || source.trim() === '') continue;
    try {
      entries.push(`  ${JSON.stringify(name)}: ${generateBody(source, options)}`);
      compiledNames.add(name);
    } catch (error) {
      if (!(error instanceof ExpressionCodegenError)) {
        throw error;
      }
      const record = { source, reason: error.message };
      if (SECURITY_REFUSAL.test(error.message)) {
        accumulator.refusals.push(record);
      } else {
        accumulator.gaps.push(record);
      }
    }
  }
  return { entries, compiledNames };
}

/**
 * Compiles one executable body, preferring the expression-program generator.
 *
 * A run of expressions -- `count++`, `busy = true; save()` -- takes the same
 * path a template binding does, so it emits the same guarded primitives.
 * Anything with real statement syntax goes to the action compiler, which parses
 * it properly and rewrites only how free identifiers resolve.
 * @param {string} source - The body source.
 * @param {{ambient?: boolean}} [options] - `ambient: true` for an `<action>` or `<resource>` body.
 * @returns {string} JavaScript source for the function.
 */
function generateBody(source, options = {}) {
  try {
    return compileStatementsToSource(source, options);
  } catch (error) {
    if (!(error instanceof ExpressionCodegenError) || SECURITY_REFUSAL.test(error.message)) {
      throw error;
    }
    return compileActionToSource(source, options);
  }
}

/**
 * Builds the compiled-expression statics for one component class.
 * @param {string} className - The generated class name.
 * @param {object} collected - Output of {@link module:lib/compiler/codegen/collect}.
 * @param {string[]} collected.expressions - Value expressions.
 * @param {string[]} collected.statements - Inline handler bodies.
 * @param {Object<string, string>} [collected.actions] - Action bodies by name.
 * @param {Object<string, string>} [collected.resources] - Resource bodies by name.
 * @returns {CompiledTable} The generated source and what it covers.
 */
export function buildExpressionTable(className, collected) {
  const accumulator = { refusals: [], gaps: [] };

  const expressionEntries = buildEntries(collected.expressions || [], compileExpressionToSource, accumulator);

  const statementEntries = buildEntries(collected.statements || [], generateBody, accumulator);
  // Action and resource bodies are ordinary JavaScript and may use browser
  // globals; inline handlers above keep the template rule.
  const actions = buildNamedEntries(collected.actions, accumulator, { ambient: true });
  const resources = buildNamedEntries(collected.resources, accumulator, { ambient: true });

  const parts = [];
  if (expressionEntries.length > 0) {
    parts.push(`${className}.__axExprs = {\n${expressionEntries.join(',\n')}\n};`);
  }
  if (statementEntries.length > 0) {
    parts.push(`${className}.__axStmts = {\n${statementEntries.join(',\n')}\n};`);
  }
  if (actions.entries.length > 0) {
    parts.push(`${className}.__axActions = {\n${actions.entries.join(',\n')}\n};`);
  }
  if (resources.entries.length > 0) {
    parts.push(`${className}.__axResources = {\n${resources.entries.join(',\n')}\n};`);
  }

  return {
    source: parts.length > 0 ? `\n${parts.join('\n')}\n` : '',
    compiled:
      expressionEntries.length + statementEntries.length + actions.entries.length + resources.entries.length,
    skipped: accumulator.refusals.length + accumulator.gaps.length,
    refusals: accumulator.refusals,
    gaps: accumulator.gaps,
    compiledActions: actions.compiledNames,
    compiledResources: resources.compiledNames,
  };
}
