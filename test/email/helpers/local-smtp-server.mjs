import net from 'node:net';

export function createLocalSmtpServer() {
  const messages = [];
  let failNextAttempts = 0;
  let nextMode = null;

  const consumeDataOutcome = (socket, current) => {
    if (nextMode) {
      const mode = nextMode;
      nextMode = null;
      if (mode === '421') {
        socket.write('421 Temporary failure, try again\r\n');
        return;
      }
      if (mode === '450') {
        socket.write('450 Requested mail action not taken: mailbox unavailable\r\n');
        return;
      }
      if (mode === '451') {
        socket.write('451 Requested action aborted: local error in processing\r\n');
        return;
      }
      if (mode === '550') {
        socket.write('550 5.1.1 The email account does not exist\r\n');
        return;
      }
      if (mode === 'drop') {
        socket.destroy();
        return;
      }
      if (mode === 'timeout_after_accept') {
        messages.push({ ...current });
        // Simulate server accepting DATA but hanging before sending 250 OK
        return;
      }
    }
    if (failNextAttempts > 0) {
      failNextAttempts--;
      socket.write('421 Temporary failure, try again\r\n');
    } else {
      messages.push({ ...current });
      socket.write('250 2.0.0 OK queued\r\n');
    }
  };

  const server = net.createServer((socket) => {
    socket.write('220 localhost ESMTP LocalTest\r\n');
    let state = 'CMD';
    let current = { from: '', to: [], data: '' };
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');

      if (state === 'DATA') {
        const endIdx = buffer.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          current.data += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          state = 'CMD';
          consumeDataOutcome(socket, current);
          current = { from: '', to: [], data: '' };
        }
        return;
      }

      let nl;
      while ((nl = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();

        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
        } else if (upper.startsWith('AUTH ')) {
          if (nextMode === '535') {
            nextMode = null;
            socket.write('535 5.7.8 Authentication credentials invalid\r\n');
          } else {
            socket.write('235 2.7.0 Authentication successful\r\n');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.to.push(line.slice(8).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          state = 'DATA';
          socket.write('354 Start mail input; end with <CRLF>.<CRLF>\r\n');
          if (buffer.includes('\r\n.\r\n')) {
            const endIdx = buffer.indexOf('\r\n.\r\n');
            current.data += buffer.slice(0, endIdx);
            buffer = buffer.slice(endIdx + 5);
            state = 'CMD';
            consumeDataOutcome(socket, current);
            current = { from: '', to: [], data: '' };
          }
          break;
        } else if (upper === 'NOOP') {
          socket.write('250 OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
          break;
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  return {
    messages,
    setFailNextAttempts(count) {
      failNextAttempts = count;
    },
    setNextMode(mode) {
      nextMode = mode;
    },
    listen() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(addr.port);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
