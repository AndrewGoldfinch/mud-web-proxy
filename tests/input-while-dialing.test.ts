/**
 * Input sent while the proxy is still dialing the game reaches the game.
 *
 * Clients are told the session exists before the dial finishes, and a game
 * that ignores the TLS attempt keeps it open for four seconds. Everything
 * typed in that gap used to be dropped without a word.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import net from 'net';
import { SessionIntegration } from '../src/session-integration.js';
import { MAX_HELD_INPUT_BYTES, Session } from '../src/session.js';
import type { SocketExtended } from '../src/types/index.js';
import { asDouble } from './support/doubles';

const TLS_HANDSHAKE_RECORD = 0x16;

interface Game {
  port: number;
  /** Plaintext received, one entry per connection that sent any. */
  received: () => string[];
}

const servers: net.Server[] = [];
const sessions: Session[] = [];
const integrations: SessionIntegration[] = [];

afterEach(() => {
  for (const integration of integrations.splice(0)) integration.shutdown();
  for (const session of sessions.splice(0)) session.close();
  for (const server of servers.splice(0)) server.close();
});

/** A game that never speaks first, and ends a TLS attempt when told to. */
const startGame = async (endTlsAttempt: boolean): Promise<Game> => {
  const plain = new Map<net.Socket, string>();
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (data: Buffer) => {
      if (data[0] === TLS_HANDSHAKE_RECORD) {
        if (endTlsAttempt) setTimeout(() => socket.destroy(), 100);
        return;
      }
      plain.set(socket, (plain.get(socket) ?? '') + data.toString());
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  // SAFETY: a server listening on a TCP port always has an AddressInfo.
  const address = server.address() as net.AddressInfo;
  return { port: address.port, received: () => [...plain.values()] };
};

const newSession = (port: number): Session => {
  const session = new Session('127.0.0.1', port);
  sessions.push(session);
  return session;
};

const waitUntil = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await Bun.sleep(5);
  }
};

describe('input sent while the game is being dialed', () => {
  test('arrives once, in order, ahead of later input', async () => {
    const game = await startGame(true);
    const session = newSession(game.port);
    const connecting = session.connect();
    expect(session.sendInput('one\r\n')).toBe(true);
    await Bun.sleep(20);
    expect(session.sendInput('two\r\n')).toBe(true);
    expect(session.telnetConnected).toBe(false);

    await connecting;
    expect(session.sendInput('three\r\n')).toBe(true);

    const expected = 'one\r\ntwo\r\nthree\r\n';
    await waitUntil(() => (game.received()[0]?.length ?? 0) >= 17);
    expect(game.received()).toEqual([expected]);
  });

  test('survives a TLS attempt the game ignores', async () => {
    const game = await startGame(false);
    const session = newSession(game.port);
    const connecting = session.connect();
    session.sendInput('look\r\n');
    await connecting;
    await waitUntil(() => game.received().length > 0);
    expect(game.received()).toEqual(['look\r\n']);
  }, 10_000);

  test('is discarded when the dial fails', async () => {
    const game = await startGame(true);
    servers[0].close();
    const session = newSession(game.port);
    const failed = session.connect();
    session.sendInput('secret\r\n');
    await expect(failed).rejects.toThrow();

    const next = await startGame(true);
    session.mudPort = next.port;
    await session.connect();
    session.sendInput('hello\r\n');
    await waitUntil(() => next.received().length > 0);
    expect(next.received()).toEqual(['hello\r\n']);
  });

  test('is discarded when the session closes', async () => {
    const game = await startGame(true);
    const session = newSession(game.port);
    const connecting = session.connect();
    session.sendInput('secret\r\n');
    session.close();
    await expect(connecting).rejects.toThrow();
    await Bun.sleep(200);
    expect(game.received()).toEqual([]);
  });

  test('is discarded when another dial replaces this one', async () => {
    const game = await startGame(true);
    const session = newSession(game.port);
    const replaced = session.connect();
    session.sendInput('secret\r\n');
    const connecting = session.connect();
    session.sendInput('hello\r\n');
    await expect(replaced).rejects.toThrow();
    await connecting;
    await waitUntil(() => game.received().length > 0);
    expect(game.received()).toEqual(['hello\r\n']);
  });

  test('takes no room when it is empty', async () => {
    const game = await startGame(true);
    const session = newSession(game.port);
    const connecting = session.connect();
    const sent: (string | Buffer)[] = [];
    const send = session.sendToMud.bind(session);
    session.sendToMud = (data: string | Buffer): boolean => {
      sent.push(data);
      return send(data);
    };
    expect(session.sendInput('')).toBe(true);
    expect(session.sendInput('look\r\n')).toBe(true);
    await connecting;
    expect(sent).toEqual(['look\r\n']);
  });

  test('is refused beyond the limit, keeping what was held', async () => {
    const game = await startGame(true);
    const session = newSession(game.port);
    const connecting = session.connect();
    expect(session.sendInput('look\r\n')).toBe(true);
    // Two bytes per character: the limit counts bytes.
    const tooMuch = 'é'.repeat(MAX_HELD_INPUT_BYTES / 2);
    expect(session.sendInput(tooMuch)).toBe(false);
    await connecting;
    await waitUntil(() => game.received().length > 0);
    expect(game.received()).toEqual(['look\r\n']);
  });
});

describe('a client that sends as soon as it is told the session exists', () => {
  interface ClientMessage {
    type: string;
    host?: string;
    port?: number;
    text?: string;
  }

  interface Client {
    messages: string[];
    send: (message: ClientMessage) => void;
  }

  const connectClient = async (port: number): Promise<Client> => {
    const integration = new SessionIntegration({
      sessions: {
        maxPerIP: 5,
        maxPerDevice: 5,
        maxGlobal: 5,
        timeoutHours: 24,
      },
      targets: {
        targetMode: 'fixed',
        defaultHost: '127.0.0.1',
        defaultPort: port,
      },
    });
    integrations.push(integration);
    const messages: string[] = [];
    const socket = asDouble<SocketExtended>()(new EventEmitter());
    socket.readyState = 1;
    socket.remoteAddress = '127.0.0.1';
    socket.sendUTF = (data: string | Buffer) => {
      messages.push(String(data));
    };
    socket.terminate = () => {};
    socket.ttype = [];
    socket.compressed = 0;
    socket.req = asDouble<SocketExtended['req']>()({
      headers: {},
      connection: { remoteAddress: '127.0.0.1' },
      url: '/',
      method: 'GET',
    });
    const send = (message: ClientMessage): void => {
      integration.parseNewMessage(
        socket,
        Buffer.from(JSON.stringify(message)),
      );
    };
    send({ type: 'connect', host: '127.0.0.1', port });
    await waitUntil(() => messages.some((m) => m.includes('"session"')));
    return { messages, send };
  };

  test('has its first line delivered', async () => {
    const game = await startGame(true);
    const client = await connectClient(game.port);
    client.send({ type: 'input', text: 'testuser\r\n' });
    await waitUntil(() => game.received().length > 0);
    expect(game.received()).toEqual(['testuser\r\n']);
    expect(client.messages.join()).not.toContain('error');
  });

  test('is told when input is refused', async () => {
    const game = await startGame(true);
    const client = await connectClient(game.port);
    const half = 'x'.repeat(MAX_HELD_INPUT_BYTES / 2 + 1);
    client.send({ type: 'input', text: half });
    client.send({ type: 'input', text: half });
    expect(client.messages.join()).toContain('input_refused');
  });
});
