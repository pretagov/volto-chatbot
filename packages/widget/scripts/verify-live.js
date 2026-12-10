#!/usr/bin/env node
/**
 * Drives real chat turns against live Onyx through the widget's own fetch
 * wrapper, with no server in between.
 *
 * The unit tests prove the translation is correct against a mock we wrote. This
 * is the check that the real backend accepts what the widget sends and emits
 * what we think it does - which matters, because a mock serving a dead contract
 * is exactly what hid the broken demo, twice.
 *
 * All questions go to one chat, as a visitor's would: the first creates the
 * session inside its turn, and the rest prove follow-ups reach that session.
 *
 * It also counts how many turns searched. The widget cannot force a search, so
 * the persona's instructions must make it search; this is how to see they do.
 *
 * Usage:
 *   node scripts/verify-live.js
 *   ONYX_URL=https://pg-demo-onyx.fly.dev PERSONA=17 \
 *     QUESTIONS=$'First question\nSecond question' node scripts/verify-live.js
 */
import { installFetchWrapper } from '../src/app/fetchWrapper.js';

const ONYX_URL = process.env.ONYX_URL || 'https://pg-demo-onyx.fly.dev';
const PERSONA = process.env.PERSONA || '12';
const QUESTIONS = (process.env.QUESTIONS || process.env.QUESTION || 'How do I pay my council tax?')
  .split('\n')
  .map((q) => q.trim())
  .filter(Boolean);

installFetchWrapper({ onyxBaseUrl: ONYX_URL, personaId: PERSONA });

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

console.log(`\nverifying against ${ONYX_URL} as persona ${PERSONA}, no server\n`);

// The widget calls these exact paths; the wrapper is what turns them into Onyx.
const health = await fetch('/_da/health');
check('health reaches Onyx', health.ok, `status ${health.status}`);

const sessionRes = await fetch('/_da/chat/create-chat-session', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({}),
});
const session = sessionRes.ok ? await sessionRes.json() : {};
check('create-chat-session succeeds', sessionRes.ok, `status ${sessionRes.status}`);

async function askOnce(question) {
  console.log(`\n  question: ${question}`);
  if (!session.chat_session_id) return false;

  const answerRes = await fetch('/_da/chat/send-message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: question, chat_session_id: session.chat_session_id }),
  });
  const raw = await answerRes.text();
  check('send-message is accepted', answerRes.ok, `status ${answerRes.status} ${answerRes.ok ? '' : raw.slice(0, 300)}`);
  if (!answerRes.ok) return false;

  const packets = raw
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  check('no Packet envelopes survived translation', packets.every((p) => p.obj === undefined));
  const errors = packets.filter((p) => p.error);
  check('no error packet', errors.length === 0, errors.map((p) => p.error).join('; '));

  const pieces = packets.filter((p) => p.answer_piece && !p.answer_type);
  const text = pieces.map((p) => p.answer_piece).join('');
  check('an answer arrived', text.length > 0, `${text.length} chars in ${pieces.length} pieces`);
  const searched = packets.some((p) => p.top_documents);
  console.log(`  ${searched ? 'searched' : 'DID NOT SEARCH'}: ${text.slice(0, 160).replace(/\s+/g, ' ')}…`);
  return searched;
}

let searchedCount = 0;
for (const question of QUESTIONS) {
  if (await askOnce(question)) searchedCount += 1;
}
check(
  'every turn searched the persona\'s documents',
  searchedCount === QUESTIONS.length,
  `${searchedCount}/${QUESTIONS.length}`,
);

console.log(failures ? `\n${failures} check(s) failed\n` : '\nall checks passed\n');
process.exit(failures ? 1 : 0);
