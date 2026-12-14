// Stand-in SMTP server for local tests (plain, no TLS). Records each email to a JSON file.
// Login: any user with password "good-app-pass" is accepted; anything else is refused with 535.
// Usage: node scripts/smtp-mock.mjs [port] [outFile]
import net from 'node:net';
import fs from 'node:fs';

const port = Number(process.argv[2] || 2526);
const out = process.argv[3] || '/tmp/smtp-mock.json';
const sent = [];
fs.writeFileSync(out, '[]');

net.createServer((sock) => {
  let buf = ''; let data = null; let env = { from: null, rcpt: [], authed: false, user: null };
  let pendingLogin = null;
  const say = (s) => sock.write(`${s}\r\n`);
  say('220 mock.local ESMTP ready');
  sock.on('data', (chunk) => {
    buf += chunk.toString('latin1');
    for (;;) {
      if (data !== null) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        data += buf.slice(0, end);
        buf = buf.slice(end + 5);
        sent.push({ ...env, raw: Buffer.from(data, 'latin1').toString('utf8').replace(/^\.\./gm, '.') });
        fs.writeFileSync(out, JSON.stringify(sent, null, 1));
        data = null; env = { from: null, rcpt: [], authed: env.authed, user: env.user };
        say('250 2.0.0 Ok: queued as MOCK123456');
        continue;
      }
      const i = buf.indexOf('\r\n');
      if (i < 0) return;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (pendingLogin === 'user') { env.user = Buffer.from(line, 'base64').toString(); pendingLogin = 'pass'; say('334 UGFzc3dvcmQ6'); continue; }
      if (pendingLogin === 'pass') { pendingLogin = null; const ok = Buffer.from(line, 'base64').toString() === 'good-app-pass'; env.authed = ok; say(ok ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication failed'); continue; }
      const cmd = line.toUpperCase();
      if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) { say('250-mock.local'); say('250-SIZE 35000000'); say('250 AUTH PLAIN LOGIN'); }
      else if (cmd.startsWith('AUTH PLAIN')) {
        const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
        env.user = u; env.authed = p === 'good-app-pass';
        say(env.authed ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication failed');
      } else if (cmd === 'AUTH LOGIN') { pendingLogin = 'user'; say('334 VXNlcm5hbWU6'); }
      else if (cmd.startsWith('MAIL FROM:')) { if (!env.authed) { say('530 5.7.0 Authentication required'); continue; } env.from = line.slice(10).replace(/[<>]/g, ''); say('250 2.1.0 Ok'); }
      else if (cmd.startsWith('RCPT TO:')) { env.rcpt.push(line.slice(8).replace(/[<>]/g, '')); say('250 2.1.5 Ok'); }
      else if (cmd === 'DATA') { data = ''; say('354 End data with <CR><LF>.<CR><LF>'); }
      else if (cmd === 'QUIT') { say('221 2.0.0 Bye'); sock.end(); }
      else if (cmd === 'RSET' || cmd === 'NOOP') say('250 Ok');
      else say('502 5.5.2 Command not recognised');
    }
  });
  sock.on('error', () => {});
}).listen(port, '127.0.0.1', () => console.log(`smtp mock on ${port}, writing ${out}`));
