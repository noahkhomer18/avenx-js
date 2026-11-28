/**
 * @file productionHandlerNames.test.js
 * @description A production build must name the action a failing handler calls.
 *
 * Issue #2041: the development build labels a failing event handler with its
 * statement source, but a production build only had `handler #<index>` -- an
 * index into a table the developer cannot see. The compiler already ships the
 * action names as keys of `__axActions`, so it can also ship one name per
 * handler statement: the action a statement calls when it is exactly one call
 * to a declared action, and null otherwise. The runtime uses that table only
 * when the development source table is absent, and inline expressions keep
 * their `handler #<index>` fallback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../helpers/register-happy-dom.js';
import ComponentParser from '../../lib/compiler/ComponentParser.js';
import StyleProcessor from '../../lib/compiler/StyleProcessor.js';
import { AvenxComponent } from '../../lib/core/runtime/AvenxComponent.js';
import { AvenxPage } from '../../lib/core/runtime/AvenxPage.js';
import { EXPRESSION_OPS } from '../../lib/core/expression/ops.js';
import { logger } from '../../lib/core/runtime/AvenxLogger.js';
import { flushPromises } from '../../lib/core/testing.js';

const REPRO = `<state a="1" />
<action name="plainBoom">
    this.state.a = 2;
    throw new Error('plain boom');
</action>
<action name="namedHelper">
    this.plainBoom();
</action>
<div>
  <button id="b1" @click="plainBoom()">plain</button>
  <button id="b2" @click="namedHelper()">nested</button>
  <button id="b3" @click="this.state.a = 3; throw new Error('inline boom')">inline</button>
</div>
`;

let seq = 0;

/**
 * Compiles one component in the requested build mode and returns the class.
 * @param {string} source - Component source in Avenx authoring format.
 * @param {boolean} production - Whether to compile as a production build.
 * @returns {Function} The compiled component class.
 */
function compileInMode(source, production) {
  const name = `HandlerNames${seq++}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avenx-handler-names-'));
  const file = path.join(dir, `${name}.component.js`);
  fs.writeFileSync(file, source);
  const parser = new ComponentParser(new StyleProcessor(), [], {});
  parser.production = production;
  const code = parser.parse(file, 'component');
  const opNames = Object.keys(EXPRESSION_OPS);
  const opValues = opNames.map((key) => EXPRESSION_OPS[key]);
  const factory = new Function('AvenxComponent', 'AvenxPage', ...opNames, `${code}\nreturn ${name};`);
  const ComponentClass = factory(AvenxComponent, AvenxPage, ...opValues);
  fs.rmSync(dir, { recursive: true, force: true });
  return ComponentClass;
}

/**
 * Mounts a compiled component on its own host.
 * @param {Function} ComponentClass - The compiled class.
 * @returns {{host: Element, component: object}} The host and instance.
 */
function mount(ComponentClass) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const component = new ComponentClass({}, {});
  component.mount(host);
  return { host, component };
}

/**
 * Dispatches one click and flushes microtasks.
 * @param {Element} element - The element to click.
 * @returns {Promise<void>}
 */
async function dispatchClick(element) {
  element.dispatchEvent(new CustomEvent('click', { bubbles: true, cancelable: true }));
  await flushPromises();
}

/**
 * Captures logger.error output for one test.
 * @param {object} t - The node:test context.
 * @returns {string[]} Captured log lines.
 */
function captureErrors(t) {
  const errors = [];
  const originalError = logger.error;
  logger.error = (...args) => errors.push(args.map(String).join(' '));
  t.after(() => {
    logger.error = originalError;
  });
  return errors;
}

test('a production build names the action each handler calls', async (t) => {
  const errors = captureErrors(t);
  const ComponentClass = compileInMode(REPRO, true);
  assert.deepStrictEqual(
    ComponentClass.__axProgramStmtNames,
    ['plainBoom', 'namedHelper', null],
    'the production table names action calls and leaves the inline statement null',
  );
  const { host, component } = mount(ComponentClass);
  t.after(() => {
    component.unmount();
    host.remove();
  });

  await dispatchClick(host.querySelector('#b1'));
  assert.ok(
    errors.some((line) => line.includes('AVX_R09') && line.includes('statement "plainBoom"')),
    `the direct call should be named, got: ${JSON.stringify(errors)}`,
  );
  assert.ok(!errors.some((line) => line.includes('handler #0')), 'the direct call must not fall back to its index');

  errors.length = 0;
  await dispatchClick(host.querySelector('#b2'));
  assert.ok(
    errors.some((line) => line.includes('AVX_R09') && line.includes('statement "namedHelper"')),
    `the clicked action should be named, not the one that threw, got: ${JSON.stringify(errors)}`,
  );
  assert.ok(!errors.some((line) => line.includes('plainBoom')), 'the nested failure must name the clicked action');
});

test('a production build omits the names table when no handler calls an action', () => {
  const ComponentClass = compileInMode(
    '<state a="1" />\n<div><button @click="this.state.a = 2; throw new Error(\'inline boom\')">inline</button></div>',
    true,
  );
  assert.strictEqual(
    ComponentClass.__axProgramStmtNames,
    undefined,
    'a table with only null entries would be dead weight',
  );
});

test('an inline expression in a production build keeps its handler index', async (t) => {
  const errors = captureErrors(t);
  const ComponentClass = compileInMode(REPRO, true);
  const inlineIndex = ComponentClass.__axProgramStmtNames.indexOf(null);
  assert.notStrictEqual(inlineIndex, -1, 'the inline statement must have a null name entry');

  const { host, component } = mount(ComponentClass);
  t.after(() => {
    component.unmount();
    host.remove();
  });

  await dispatchClick(host.querySelector('#b3'));
  assert.ok(
    errors.some((line) => line.includes('AVX_R09') && line.includes(`statement "handler #${inlineIndex}"`)),
    `an inline expression should fall back to handler #${inlineIndex}, got: ${JSON.stringify(errors)}`,
  );
});

test('a development build still names the statement source', async (t) => {
  const errors = captureErrors(t);
  const ComponentClass = compileInMode(REPRO, false);
  assert.ok(Array.isArray(ComponentClass.__axProgramStmtSrc), 'development keeps the statement source table');
  assert.strictEqual(
    ComponentClass.__axProgramStmtNames,
    undefined,
    'development does not need the action-name table',
  );

  const { host, component } = mount(ComponentClass);
  t.after(() => {
    component.unmount();
    host.remove();
  });

  await dispatchClick(host.querySelector('#b1'));
  assert.ok(
    errors.some((line) => line.includes('AVX_R09') && line.includes('statement "plainBoom()"')),
    `development should name the statement source, got: ${JSON.stringify(errors)}`,
  );

  errors.length = 0;
  await dispatchClick(host.querySelector('#b2'));
  assert.ok(
    errors.some((line) => line.includes('AVX_R09') && line.includes('statement "namedHelper()"')),
    `development should name the nested statement source, got: ${JSON.stringify(errors)}`,
  );
});

test('a production build passes the action name to error handlers as the phase', async (t) => {
  captureErrors(t);
  const ComponentClass = compileInMode(REPRO, true);
  const { host, component } = mount(ComponentClass);
  t.after(() => {
    component.unmount();
    host.remove();
  });
  const phases = [];
  component.$app = { _handleError: (_error, _component, phase) => phases.push(phase) };

  await dispatchClick(host.querySelector('#b1'));
  await dispatchClick(host.querySelector('#b2'));
  await dispatchClick(host.querySelector('#b3'));
  assert.deepStrictEqual(
    phases,
    ['eventHandler:plainBoom', 'eventHandler:namedHelper', 'eventHandler'],
    'the phase names the clicked action, as a development build does, and stays plain for an inline expression',
  );
});
