/**
 * A missing STARTTLS advertisement must not reach AUTH.
 *
 * Port 587 speaks cleartext until the upgrade. nodemailer 7.0.13 sends
 * STARTTLS when the server advertises it or when requireTLS is set, and it
 * authenticates only after the handshake emits connect. A refused STARTTLS
 * emits an error instead, unless opportunisticTLS is set. This server omits
 * STARTTLS, rejects the upgrade, and would accept AUTH, so a client that
 * continues is a failed test.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { describe, expect, it } from 'vitest';
import { office365TransportSecurity } from './emailService';

describe('Office 365 transport', () => {
  it('requires STARTTLS and leaves groups and the minimum version unset', () => {
    expect(office365TransportSecurity()).toEqual({
      host: 'smtp.office365.com',
      port: 587,
      secure: false, // pragma: allowlist secret
      requireTLS: true, // pragma: allowlist secret
    });
    const source = readFileSync(new URL('./emailService.ts', import.meta.url), 'utf8');
    expect(source).toContain('...office365TransportSecurity()');
    expect(source).toContain('nodemailer.createTransport(SMTP_CONFIG)');
  });

  it('does not AUTH when EHLO omits STARTTLS', async () => {
    const commands: string[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.setEncoding('utf8');
      socket.on('close', () => sockets.delete(socket));
      let buffer = '';
      socket.write('220 local.test ESMTP\r\n');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line) continue;
          commands.push(line);
          const verb = line.split(' ')[0]?.toUpperCase();
          if (verb === 'EHLO' || verb === 'HELO' || verb === 'LHLO') {
            socket.write('250-local.test\r\n250 AUTH LOGIN PLAIN\r\n');
          } else if (verb === 'STARTTLS') {
            socket.write('454 4.7.0 unavailable\r\n');
          } else if (verb === 'QUIT') {
            socket.write('221 bye\r\n');
            socket.end();
          } else {
            socket.write('250 OK\r\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const security = office365TransportSecurity();
    const transport = nodemailer.createTransport({
      ...security,
      host: '127.0.0.1',
      port,
      auth: { user: 'unit-test', pass: 'not-a-mailbox-secret' },
      connectionTimeout: 2000,
      greetingTimeout: 2000,
      socketTimeout: 2000,
    });

    try {
      await expect(
        transport.sendMail({
          from: 'unit-test@example.invalid',
          to: 'unit-test@example.invalid',
          subject: 'probe',
          text: 'probe',
        }),
      ).rejects.toMatchObject({ code: 'ETLS', command: 'STARTTLS' });
    } finally {
      transport.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(commands.some((line) => /^(EHLO|HELO|LHLO)\b/i.test(line))).toBe(true); // pragma: allowlist secret
    expect(commands.some((line) => /^AUTH\b/i.test(line))).toBe(false); // pragma: allowlist secret
  });
});
