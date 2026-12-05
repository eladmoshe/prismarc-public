import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numberShortcutIndex } from '../../quick-switcher-keyboard.js';

const optionDigitEvent = (digit, key = String(digit)) => ({ key, code: `Digit${digit}`, altKey: true });

test('Option/Alt addresses displayed rows two through ten by physical number-row key', () => {
    for (const digit of '123456789') {
        const index = Number(digit);
        const event = optionDigitEvent(digit);
        assert.equal(numberShortcutIndex(event, index + 1), index, digit);
        assert.equal(numberShortcutIndex(event, index), null, `missing row for ${digit}`);
    }
    assert.equal(numberShortcutIndex(optionDigitEvent(1, '¡'), 2), 1);
    assert.equal(numberShortcutIndex(optionDigitEvent(9, '1'), 10), 9);
    assert.equal(numberShortcutIndex(optionDigitEvent(1), 0), null);
});

test('plain digits, zero, and number-pad keys are not result shortcuts', () => {
    for (const digit of '0123456789') {
        const plain = { key: digit, code: `Digit${digit}` };
        assert.equal(numberShortcutIndex(plain, 12), null, digit);
        assert.equal(numberShortcutIndex({ ...plain, repeat: true }, 12), null, `repeated ${digit}`);
    }
    for (const event of [optionDigitEvent(0), { key: '1', altKey: true },
        { ...optionDigitEvent(1), code: 'Numpad1' }, { ...optionDigitEvent(1), code: 'KeyA' },
        { key: 'Enter', code: 'Enter', altKey: true }]) {
        assert.equal(numberShortcutIndex(event, 12), null, event.code);
    }
});

test('Option/Alt shortcuts leave other modifiers, composition and handled events alone', () => {
    const event = optionDigitEvent(1, '¡');
    for (const guard of ['metaKey', 'ctrlKey', 'shiftKey', 'isComposing', 'defaultPrevented']) {
        assert.equal(numberShortcutIndex({ ...event, [guard]: true }, 9), null, guard);
    }
    assert.equal(numberShortcutIndex({ ...event, keyCode: 229 }, 9), null);
    assert.equal(numberShortcutIndex({ ...event, getModifierState: modifier => modifier === 'AltGraph' }, 9), null);
});

test('repeated Option/Alt shortcuts for existing rows can be consumed without activating again', () => {
    const event = { ...optionDigitEvent(1, '¡'), repeat: true };
    assert.equal(numberShortcutIndex(event, 2), 1);
    assert.equal(numberShortcutIndex(event, 1), null);
});
