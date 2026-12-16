// Outside services for voice / text commands:
// - Claude (Anthropic) reads the command and returns one structured action.
// - Sarvam turns recorded speech (Hindi, English, Hinglish) into text.
// Keys are Cloudflare Secrets: ANTHROPIC_API_KEY, SARVAM_API_KEY. ASSIST_DEV_BASE points both at a local stand-in for tests.
import { ASSIST_PARTS } from './assist.js';

const err = (status, message) => Object.assign(new Error(message), { status });

const TOOL = {
  name: 'command',
  description: 'The one action the user wants in TrackMyRMA, with the details they said.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create_rma', 'open_rma', 'printer_history', 'list_rmas', 'set_oem_rma', 'goods_received', 'dispatch_customer', 'close_rma', 'open_conversion', 'list_conversions', 'open_page', 'unknown'] },
      serial: { type: 'string', description: 'Printer serial number, letters and digits only, upper case' },
      ticket: { type: 'string', description: 'RMA number as said, e.g. "43" or "INF-RMA-2612-0043"' },
      faulty_part: { type: 'string', enum: ASSIST_PARTS },
      complaint: { type: 'string', description: 'The fault in short English, e.g. "faded print, lines on label"' },
      customer: { type: 'string' },
      oem: { type: 'string', description: 'OEM code or name, e.g. TSC, Printronix, Honeywell' },
      status_group: { type: 'string', enum: ['open', 'awaiting_oem_rma', 'at_oem', 'back_from_oem', 'sent_to_customer', 'not_closed'] },
      older_than_days: { type: 'integer' },
      oem_rma_number: { type: 'string' },
      part_serial: { type: 'string', description: 'Serial of the part received back from the OEM' },
      challan: { type: 'string' },
      docket: { type: 'string', description: 'Courier name and docket number' },
      remarks: { type: 'string' },
      model_from: { type: 'string' },
      model_to: { type: 'string' },
      page: { type: 'string', enum: ['dashboard', 'rmas', 'new_rma', 'batches', 'conversions', 'new_conversion', 'care_packs', 'reminders', 'reports', 'devices'] },
      reply: { type: 'string', description: 'Only for unknown: one short English sentence saying what is missing' },
    },
    required: ['action'],
  },
};

function system(ctx) {
  return `You turn short spoken or typed commands from staff of a printer service company into one action in their RMA (repair) app.
Commands may be in English, Hindi (Devanagari or Roman) or mixed Hinglish, and may come from speech recognition with spelling errors.
Hindi hints: "kharab / kaam nahi kar raha / problem" = faulty; "bana do / banao / create karo" = create; "dikhao / batao" = show; "daal do / update karo" = set;
"aa gaya / mil gaya / receive ho gaya" (from OEM) = goods_received; "bhej diya / dispatch kar diya" (to customer) = dispatch_customer; "band karo / close karo" = close_rma;
"din" = days; "se zyada / se upar" = more than; "pending at TSC / TSC pe" = status_group at_oem with oem TSC.
Spoken numbers in Hindi or English must become digits. Serials: remove spaces, upper case (letters read aloud like "T E B T" join up).
"head / print head / TPH" = faulty_part Head. "platen / roller" = Platen roller. "board / mainboard" = Main board.
For lists without a status, use not_closed. "Waiting for OEM RMA number" = awaiting_oem_rma.
Use only facts the user said; never invent serials, numbers or names. If the command is not one of the actions, use unknown with a short reply.
Known customers: ${ctx.customers.slice(0, 150).join('; ') || 'none'}.
Known OEMs: ${ctx.oems.join('; ') || 'none'}.
Today is ${ctx.today}.`;
}

export async function assistInterpret(env, text, ctx) {
  const base = env.ASSIST_DEV_BASE || 'https://api.anthropic.com';
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.ASSIST_MODEL || 'claude-haiku-5-5', max_tokens: 500, system: system(ctx),
      tools: [TOOL], tool_choice: { type: 'tool', name: 'command' }, messages: [{ role: 'user', content: text }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = data?.error?.message || `HTTP ${res.status}`;
    throw err(res.status === 401 ? 503 : 502, res.status === 401 ? 'The Claude key is not accepted. An Admin should check ANTHROPIC_API_KEY in Cloudflare.' : `Claude could not read the command right now (${m}). Try again.`);
  }
  const tu = (data.content || []).find((c) => c.type === 'tool_use');
  return tu?.input || { action: 'unknown' };
}

export async function assistTranscribe(env, audio, mime) {
  if (!env.SARVAM_API_KEY) throw err(503, 'Voice is not set up (the Sarvam key is missing). Type the command instead.');
  if (!audio || audio.byteLength < 800) throw err(422, 'Nothing was heard. Hold the button, speak, then let go.');
  const base = env.ASSIST_DEV_BASE || 'https://api.sarvam.ai';
  const fd = new FormData();
  const ext = /ogg/.test(mime) ? 'ogg' : /mp4|m4a|aac/.test(mime) ? 'm4a' : /wav/.test(mime) ? 'wav' : 'webm';
  fd.append('file', new Blob([audio], { type: mime || 'audio/webm' }), `command.${ext}`);
  fd.append('model', env.SARVAM_STT_MODEL || 'saaras:v3');
  fd.append('mode', 'codemix');
  const res = await fetch(`${base}/speech-to-text`, { method: 'POST', headers: { 'api-subscription-key': env.SARVAM_API_KEY }, body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw err(502, `Voice could not be read right now (${data?.error?.message || data?.message || `HTTP ${res.status}`}). Type the command instead.`);
  return { text: String(data.transcript || '').trim(), language: data.language_code || null };
}
