// Local stand-in for Claude (/v1/messages) and Sarvam (/speech-to-text) used by smoke tests.
// Usage: node scripts/assist-mock.mjs [port]
import http from 'node:http';
const port = Number(process.argv[2] || 8799);
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
function interpret(text) {
  const t = String(text);
  const serial = (t.match(/\b([A-Z]{2,}[A-Z0-9]{6,})\b/) || [])[1];
  if (/OEM RMA number/i.test(t)) return { action: 'set_oem_rma', ticket: (t.match(/RMA\s+(\S+)\s+ka/i) || [])[1], oem_rma_number: (t.match(/number\s+(\S+)/i) || [])[1] };
  if (/bana do|create/i.test(t)) return { action: 'create_rma', serial, faulty_part: /head/i.test(t) ? 'Head' : undefined, complaint: 'faded print' };
  if (/pending/i.test(t)) return { action: 'list_rmas', status_group: 'not_closed', older_than_days: Number((t.match(/(\d+)\s*din/) || [])[1]) || undefined };
  if (/history/i.test(t)) return { action: 'printer_history', serial };
  return { action: 'unknown', reply: 'Not sure what to do.' };
}
http.createServer((req, res) => {
  let b = []; req.on('data', (c) => b.push(c)); req.on('end', () => {
    const buf = Buffer.concat(b);
    if (req.url === '/v1/messages' && req.method === 'POST') {
      if (req.headers['x-api-key'] !== 'test-claude-key') return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const body = JSON.parse(buf.toString() || '{}');
      if (body.tool_choice?.name !== 'command' || !body.tools?.[0]?.input_schema) return send(res, 400, { error: { message: 'bad request' } });
      const text = body.messages?.[0]?.content || '';
      return send(res, 200, { content: [{ type: 'tool_use', id: 'tu_1', name: 'command', input: interpret(text) }], stop_reason: 'tool_use' });
    }
    if (req.url === '/speech-to-text' && req.method === 'POST') {
      if (req.headers['api-subscription-key'] !== 'test-sarvam-key') return send(res, 403, { error: { message: 'Invalid API key' } });
      if (!/multipart\/form-data/.test(req.headers['content-type'] || '') || !buf.includes('name="file"') || !buf.includes('codemix')) return send(res, 400, { error: { message: 'file missing' } });
      return send(res, 200, { transcript: 'TEBT25370458 ka head kharab hai RMA bana do', language_code: 'hi-IN' });
    }
    send(res, 404, { error: { message: 'not found' } });
  });
}).listen(port, () => console.log(`assist mock on ${port}`));
