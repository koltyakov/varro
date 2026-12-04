import { describe, expect, it } from 'vitest';
import { isMessageAtOrAfter } from './message-order';

describe('isMessageAtOrAfter', () => {
  it.each([
    // Copied messages of one fork, across a decimal boundary.
    ['msg_0a_9', 'msg_0a_20', false],
    ['msg_0a_20', 'msg_0a_20', true],
    ['msg_0a_100', 'msg_0a_20', true],
    ['msg_0a_100', 'msg_0a_99', true],
    // The fork's own messages are newer than every copied one.
    ['msg_0b', 'msg_0a_20', true],
    ['msg_0a_100', 'msg_0b', false],
    // Other IDs keep their order.
    ['msg_02', 'msg_03', false],
    ['msg_03', 'msg_03', true],
    ['message-10', 'message-2', false],
  ])('%s against %s is %s', (message, boundary, expected) => {
    expect(isMessageAtOrAfter(message, boundary)).toBe(expected);
  });
});
