// Plain-TCP IMAP stand-in for smoke tests. Usage: node scripts/imap-mock.mjs [port]
import net from 'node:net';
const port = Number(process.argv[2] || 2143);
const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
const MAILS = [
  crlf(`From: "APAC RMA" <email@00dd500000c816tear.sfcustomeremail.com>
To: jagdish@demo.example
Subject: DA310_DA326110054_HEAD - Case #: 00770681
Date: Tue, 15 Dec 2026 10:15:00 +0530
Message-ID: <case-00770681-b@sf.example>
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable

Dear Sir,=0A
We dispatched on 10th DEC via FedEx.
The AWB# is below.
Thanks.
8601 6505 3733
- Original Message -
From: APAC RMA [tsc_rma@tscprinters.com]
`),
  crlf(`From: "APAC RMA" <email@00dd500000c816tear.sfcustomeremail.com>
To: jagdish@demo.example
Subject: =?UTF-8?B?VEUyMTBfVEVCVDk5OTlYWF9IZWFkIC0gQ2FzZSAjOiAwMDc3OTk5OQ==?=
Date: Tue, 15 Dec 2026 11:00:00 +0530
Message-ID: <case-00779999@sf.example>
Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/html; charset=utf-8

<p>Dear Sir,<br>We will arrange by R-Logic.</p>
--b1--
`),
];
net.createServer((sock) => {
  sock.write('* OK IMAP mock ready\r\n');
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('latin1');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      const [tag, cmd, ...rest] = line.split(' ');
      const C = (cmd || '').toUpperCase();
      if (C === 'LOGIN') { if (rest.join(' ').includes('"good-app-pass"')) sock.write(`${tag} OK logged in\r\n`); else sock.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`); }
      else if (C === 'EXAMINE') sock.write(`* ${MAILS.length} EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
      else if (C === 'UID' && /^SEARCH/i.test(rest[0])) sock.write(`* SEARCH ${MAILS.map((_, k) => k + 1).join(' ')}\r\n${tag} OK search done\r\n`);
      else if (C === 'UID' && /^FETCH/i.test(rest[0])) {
        const n = Number(rest[1]); const m = MAILS[n - 1];
        sock.write(`* ${n} FETCH (UID ${n} BODY[] {${Buffer.byteLength(m, 'latin1')}}\r\n`); sock.write(Buffer.from(m, 'latin1')); sock.write(`)\r\n${tag} OK fetch done\r\n`);
      } else if (C === 'LOGOUT') { sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); }
      else sock.write(`${tag} BAD unknown\r\n`);
    }
  });
  sock.on('error', () => {});
}).listen(port, () => console.log(`imap mock on ${port}`));
