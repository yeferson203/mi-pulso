// Ejecutar con: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePacket, classify, triage, cleanPhone, buildMessage, smsLink, START_PULSE, STOP_PULSE, GET_ACTIVITY, notification, chunks, parseAnswer, QUESTIONS } from './logic.js';

const hex = (s) => Uint8Array.from(s.replace(/\s/g, '').match(/../g), (h) => parseInt(h, 16));

test('lee los mensajes reales del reloj', () => {
  assert.deepEqual(parsePacket(hex('CD00 1115 010E 000C 359A 0001 0000 9D2B 6254 774B')),
    { type: 'pulse', date: '2026-12-26', seconds: 11 * 3600 + 10 * 60 + 35, bpm: 75 });
  assert.equal(parsePacket(hex('CD00 1115 010E 000C 359A 0001 0000 9D3F 6150 7346')).bpm, 70);
  assert.deepEqual(parsePacket(hex('CD00 1115 010C 000C 359A 0000 01D2 0000 0146 0009')),
    { type: 'activity', date: '2026-12-26', steps: 466, meters: 326, kcal: 9 });
});

test('ignora confirmaciones, otros mensajes y mensajes cortados', () => {
  for (const s of ['DC00 0512 1800 0901', 'CD00 051C 0108 0000', 'CD00 1115 010E 000C 359A', '']) {
    assert.equal(parsePacket(s ? hex(s) : new Uint8Array()), null);
  }
});

test('respeta el desplazamiento del búfer de Bluetooth', () => {
  const p = hex('FFFF CD00 1115 010E 000C 359A 0001 0000 9D2B 6254 774B');
  assert.equal(parsePacket(p.subarray(2)).bpm, 75);
});

test('las órdenes son exactamente las probadas en el reloj', () => {
  assert.deepEqual(START_PULSE, hex('CD0006120118000101'));
  assert.deepEqual(STOP_PULSE, hex('CD0006120118000100'));
});

test('pide los pasos y arma notificaciones con el formato de Gadgetbridge', () => {
  assert.deepEqual(GET_ACTIVITY, hex('CD0006150106000101'));
  assert.deepEqual(notification('Sí'), hex('CD000C1201120007 010000 53C3AD 20'));
  const long = notification('a'.repeat(300));
  assert.equal((long[1] << 8) | long[2], long.length - 3);
  const parts = chunks(long);
  assert.ok(parts.every((p) => p.length <= 20));
  assert.deepEqual(Uint8Array.from(parts.flatMap((p) => [...p])), long);
  assert.ok(QUESTIONS.every((q) => q.short));
});

test('entiende sí y no, y duda ante lo demás', () => {
  for (const s of ['Sí', 'si.', 'Sí, señor', 'claro que sí', 'sí me duele']) assert.equal(parseAnswer(s), true, s);
  for (const s of ['No', 'no no', 'No, gracias', 'para nada']) assert.equal(parseAnswer(s), false, s);
  for (const s of ['no puedo respirar', 'no sé', 'sí no', 'claro que no', 'siempre', 'nosotros', '', 'me duele']) assert.equal(parseAnswer(s), null, s);
});

test('clasifica el pulso en los límites', () => {
  const cases = { 0: 'none', 39: 'very-low', 40: 'low', 49: 'low', 50: 'ok', 100: 'ok', 101: 'high', 129: 'high', 130: 'very-high' };
  for (const [bpm, want] of Object.entries(cases)) assert.equal(classify(+bpm), want, bpm);
  assert.equal(classify(140, { low: 30, high: 180 }), 'very-high');
});

test('una señal de alarma siempre es urgente, con cualquier pulso', () => {
  for (const id of ['chest', 'breath', 'faint', 'neuro']) {
    for (const bpm of [0, 35, 75, 120, 160]) {
      assert.equal(triage({ [id]: true, exercise: true }, bpm).level, 'urgent');
    }
  }
});

test('orientación en los demás casos', () => {
  assert.equal(triage({}, 140).level, 'today');
  assert.equal(triage({ exercise: true }, 140).level, 'repeat');
  assert.equal(triage({ exercise: true }, 35).level, 'today');
  assert.equal(triage({ palpitations: true, exercise: true }, 110).level, 'today');
  assert.equal(triage({}, 45).level, 'repeat');
  assert.equal(triage({}, 75).level, 'none');
  assert.equal(triage({}, 0).level, 'none');
});

test('arma el SMS', () => {
  assert.equal(cleanPhone(' +57 300-000 0000 '), '+573000000000');
  const msg = buildMessage({ bpm: 75, time: '11:10', coords: { latitude: 1.5, longitude: -76.25, accuracy: 12.4 } });
  assert.match(msg, /75 por minuto \(11:10\)/);
  assert.match(msg, /q=1\.50000,-76\.25000 \(margen de 12 m\)/);
  const link = smsLink('+57 300 000 0000', msg);
  assert.ok(link.startsWith('sms:+573000000000?&body='));
  assert.equal(decodeURIComponent(link.split('body=')[1]), msg);
  assert.doesNotMatch(buildMessage(), /pulso|ubicación/);
});
