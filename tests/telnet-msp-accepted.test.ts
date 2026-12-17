/**
 * The session parser accepts MSP (MUD Sound Protocol).
 *
 * MSP used to fall through to the unknown-option arm, so the proxy answered
 * `IAC WILL MSP` with `IAC DONT MSP` and Alter Aeon left sound off until the
 * player turned it on by hand. Sound tags travel in the text stream, so
 * accepting the offer is all the proxy has to do.
 */

import { describe, expect, test } from 'bun:test';
import { asDouble } from './support/doubles';
import { TelnetParser } from '../src/telnet-parser.js';
import type { Session } from '../src/session.js';

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const MSP = 90;

interface ParserHarness {
  parser: TelnetParser;
  sent: () => number[];
}

/** A parser wired to a session that records everything sent upstream. */
function harness(): ParserHarness {
  const bytes: number[] = [];
  const session = asDouble<Session>()({
    id: 'msp-test-session',
    sendToMud: (data: Buffer) => {
      bytes.push(...data);
    },
  });
  return { parser: new TelnetParser(session), sent: () => bytes };
}

describe('an MSP offer is accepted', () => {
  test('IAC WILL MSP is answered with exactly IAC DO MSP', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, WILL, MSP]));
    expect(sent()).toEqual([IAC, DO, MSP]);
  });

  test('a repeated offer is answered once', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, WILL, MSP, IAC, WILL, MSP]));
    expect(sent()).toEqual([IAC, DO, MSP]);
  });

  test('an offer split across two reads is accepted', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, WILL]));
    parser.process(Buffer.from([MSP]));
    expect(sent()).toEqual([IAC, DO, MSP]);
  });

  test('IAC WONT MSP is confirmed, and a later offer is accepted', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, WILL, MSP]));
    parser.process(Buffer.from([IAC, WONT, MSP]));
    expect(sent()).toEqual([IAC, DO, MSP, IAC, DONT, MSP]);
    parser.process(Buffer.from([IAC, WILL, MSP]));
    expect(sent().slice(6)).toEqual([IAC, DO, MSP]);
  });

  test('IAC WONT MSP is not answered when MSP is already off', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, WONT, MSP]));
    expect(sent()).toEqual([]);
  });

  test('IAC DO MSP is refused, since the proxy never sends sound tags', () => {
    const { parser, sent } = harness();
    parser.process(Buffer.from([IAC, DO, MSP]));
    expect(sent()).toEqual([IAC, WONT, MSP]);
  });

  test('sound tags reach the client unchanged in the text', () => {
    const { parser } = harness();
    const tag = '\r\n!!SOUND(door.wav V=75)\r\n';
    const result = parser.process(
      Buffer.concat([Buffer.from([IAC, WILL, MSP]), Buffer.from(tag)]),
    );
    expect(result.segments).toEqual([
      { kind: 'text', data: Buffer.from(tag) },
    ]);
  });
});
