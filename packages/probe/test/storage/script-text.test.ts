import { describe, expect, it } from 'vitest';
import { readScript } from '../../src/storage/script-text.js';

/** Reads a script in which `|` marks the place that is asked about. */
function marked(source: string) {
  const start = source.indexOf('|');
  const text = source.replace('|', '');
  return { text, start, script: readScript(text) };
}

describe('readScript', () => {
  it.each([
    ['x({a:|b,c:1})', 'b'], ['x({a:|b})', 'b'], ['x({a:|f(b,[c;d]),c:1})', 'f(b,[c;d])'], ['a = |"x;y" + b;c', '"x;y" + b'], ['a = |`x${b;c}y;`;d', '`x${b;c}y;`'],
    ['a = |b\nc()', 'b'], ['a = |b +\nc\nd', 'b +\nc'], ['a = |b\n  .c()\nd', 'b\n  .c()'], ['a = |b // c;\nd', 'b // c;'], ['a = |b /* ; */ + c;d', 'b /* ; */ + c'],
    ['a = |/[/;]/.test(b);c', '/[/;]/.test(b)'], ['a = |b / 2; c = d / 3', 'b / 2'], ['f(|a}, b)', 'a'], ['f({a:|(b}, c)', '(b'], ['a = |b(', 'b('],
  ])('finds the end of the expression in %j', (source, expression) => {
    const { text, start, script } = marked(source);
    expect(text.slice(start, script.expressionEnd(start))).toBe(expression);
  });

  it.each([
    ['x({a:|"abc"})', true], ['x({a:|b||"abc"})', true], ['x({a:|abc12345})', true], ['x({a:|1234})', true], ['x({a:|f("abc-12345")})', true], ['x({a:|b?`abc`:c})', true],
    ['x({a:|b})', false], ['x({a:|123})', false], ['x({a:|!0})', false], ['x({a:|f("abc")})', false], ['x({a:|b.abc12345})', false], ['x({a:|abc12345(b)})', false],
    ['x({a:|function(){return "abc-12345"}})', false], ['x({a:|b,c:"abc-12345"})', false],
  ])('tells whether the expression in %j holds a value: %s', (source, expected) => {
    const { start, script } = marked(source);
    expect(script.holdsValue(start, script.expressionEnd(start))).toBe(expected);
  });

  it.each([
    ['a = "b|c"; d', '"bc"', false], ["a = 'b\\'|c'; d", "'b\\'c'", false], ['a = `b|c${d}`', '`bc', false], ['a = `b${c}|d`', 'd`', false], ['a // b|c\nd', '// bc', true], ['/* b|c */ d', '/* bc */', true], ['a = /b|c/; d', '/bc/', false],
  ])('names the part of the script in %j', (source, part, comment) => {
    const { text, start, script } = marked(source);
    const found = script.partAt(start)!;
    expect([text.slice(found.start, found.end), found.comment]).toEqual([part, comment]);
  });

  it('finds the sign of code before a place, and none in code itself', () => {
    const { start, script } = marked('x({ // a, b\n  /* c */ |d: 1 })');
    expect(script.signBefore(start)).toBe('{');
    expect(script.partAt(start)).toBeUndefined();
    expect(script.signBefore(0)).toBe('');
  });

  it.each(['{a:function(){return ', '([{', '(}', '=/[a ', '`${', '`${{a:b}}`,', '"\'', '/* c */ ', "it's\n", 'a\n', 'abc12345 '])('reads a long run of %j in time', unit => {
    const text = unit.repeat(Math.ceil(400_000 / unit.length));
    const started = performance.now();
    const script = readScript(text);
    for (let place = 0; place < text.length; place += 100) script.holdsValue(place, script.expressionEnd(place));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
