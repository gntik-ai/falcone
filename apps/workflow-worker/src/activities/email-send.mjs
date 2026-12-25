// email.send activity (change: add-flows-activity-catalog / #360; SMTP backend: #2313).
//
// Sends one plain-text message through the mail server the installation configured (deps.smtp,
// from FLOW_SMTP_*). The sender is always the configured one. Without configuration the step
// fails with CAPABILITY_UNAVAILABLE. Addresses, subject and body are never logged, never part of
// an error and never part of the result.
import { randomUUID } from 'node:crypto';
import { toNonRetryable } from './errors.mjs';
import { assertPayloadSize } from './limits.mjs';
import { isEmailAddress } from './email-address.mjs';
import { sendSmtpMessage } from './smtp-client.mjs';

const UNAVAILABLE_MESSAGE = 'email.send is not available: no platform SMTP configuration';
export const MAX_RECIPIENTS = 20;
export const MAX_SUBJECT_CHARS = 300;
export const MAX_BODY_BYTES = 256 * 1024;
// Control characters (CR and LF among them, tab excepted) and the Unicode line separators.
const HEADER_UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/;

const invalid = (message) => toNonRetryable('VALIDATION_ERROR', message);

function validate(params) {
  if (Object.hasOwn(params, 'from')) throw invalid('email.send does not accept "from": the sender is set by the platform');
  if (Object.keys(params).some((key) => !['to', 'subject', 'body'].includes(key))) throw invalid('email.send accepts to, subject and body only');
  const { to, subject, body = '' } = params;
  if (!Array.isArray(to) || to.length === 0) throw invalid('email.send requires at least one recipient in "to"');
  if (to.length > MAX_RECIPIENTS) throw invalid(`email.send accepts at most ${MAX_RECIPIENTS} recipients`);
  if (!to.every(isEmailAddress)) throw invalid('email.send recipients must be plain email addresses');
  if (typeof subject !== 'string') throw invalid('email.send requires a subject');
  if (HEADER_UNSAFE.test(subject)) throw invalid('email.send subject must not contain line breaks or control characters');
  if ([...subject].length > MAX_SUBJECT_CHARS) throw invalid(`email.send subject is longer than ${MAX_SUBJECT_CHARS} characters`);
  if (typeof body !== 'string') throw invalid('email.send body must be plain text');
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) throw invalid(`email.send body is larger than ${MAX_BODY_BYTES} bytes`);
  return { to, subject, body };
}

/** RFC 2047 encoded words for a subject that is not short printable ASCII. */
function encodeSubject(subject) {
  if (/^[\t\x20-\x7e]{0,69}$/.test(subject) && !subject.includes('=?')) return subject;
  const chunks = [''];
  for (const char of subject) {
    if (Buffer.byteLength(chunks.at(-1) + char, 'utf8') > 39) chunks.push('');
    chunks[chunks.length - 1] += char;
  }
  return chunks.map((chunk) => `=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`).join('\r\n ');
}

// The base64 body keeps lines short and never starts one with a dot.
function buildMessage({ from, to, subject, body, messageId }) {
  const encoded = Buffer.from(body.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8').toString('base64');
  return [
    `From: ${from}`,
    `To: ${to.join(',\r\n ')}`,
    `Subject: ${encodeSubject(subject)}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(encoded.match(/.{1,76}/g) ?? []),
  ].join('\r\n');
}

/**
 * @param {{ params?: object, tenant?: object, context?: object }} input
 * @param {{ smtp?: object }} [deps]  smtp: settings from smtp-settings.mjs
 */
export async function emailSend(input, deps = {}) {
  const smtp = deps?.smtp;
  if (!smtp) throw toNonRetryable('CAPABILITY_UNAVAILABLE', UNAVAILABLE_MESSAGE);
  assertPayloadSize(input, 'input');
  const { to, subject, body } = validate(input.params ?? {});
  const messageId = `<${randomUUID()}@${smtp.from.slice(smtp.from.indexOf('@') + 1)}>`;
  await sendSmtpMessage(smtp, {
    from: smtp.from, recipients: to,
    data: buildMessage({ from: smtp.from, to, subject, body, messageId }),
  }, { signal: input.context?.stepSignal });
  return { status: 'success', messageId };
}

export const emailSendInputSchema = Object.freeze({
  $id: 'flows/activity/email.send/input',
  type: 'object',
  required: ['to', 'subject'],
  properties: {
    to: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_RECIPIENTS },
    subject: { type: 'string', maxLength: MAX_SUBJECT_CHARS },
    body: { type: 'string' },
  },
  additionalProperties: false,
});

export const emailSendOutputSchema = Object.freeze({
  $id: 'flows/activity/email.send/output',
  type: 'object',
  required: ['status'],
  properties: {
    status: { type: 'string', enum: ['success'] },
    messageId: { type: 'string' },
  },
  additionalProperties: false,
});
