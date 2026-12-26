// Protocolo del reloj y reglas de salud. Sin DOM ni Bluetooth, para poder probarlo aparte.

export const SERVICE = '6e400801-b5a3-f393-e0a9-e50e24dcca9d';
export const TX = '6e400002-b5a3-f393-e0a9-e50e24dcca9d';
export const RX = '6e400003-b5a3-f393-e0a9-e50e24dcca9d';

// Las únicas órdenes que la app envía al reloj.
export const START_PULSE = Uint8Array.of(0xcd, 0, 6, 0x12, 1, 0x18, 0, 1, 1);
export const STOP_PULSE = Uint8Array.of(0xcd, 0, 6, 0x12, 1, 0x18, 0, 1, 0);

const pad = (n) => String(n).padStart(2, '0');

/** Convierte un mensaje del reloj en {type:'pulse'|'activity', ...} o null si no interesa. */
export function parsePacket(b) {
  if (b.length < 20 || b[0] !== 0xcd || b[3] !== 0x15) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const d = view.getUint16(8);
  const date = `${2000 + (d >> 9)}-${pad((d >> 5) & 15)}-${pad(d & 31)}`;
  if (b[5] === 0x0e) {
    // Los bytes 16-18 traen oxígeno y presión; se ignoran a propósito por poco fiables.
    return { type: 'pulse', date, seconds: view.getUint32(12), bpm: b[19] };
  }
  if (b[5] === 0x0c) {
    return {
      type: 'activity', date,
      steps: view.getUint32(10), meters: view.getUint32(14), kcal: view.getUint16(18),
    };
  }
  return null;
}

export const DEFAULTS = { low: 50, high: 100, phone: '', emergency: '123', voice: true };

// Límites fijos: se avisa aunque el usuario haya ampliado su rango.
const VERY_LOW = 40;
const VERY_HIGH = 130;

/** 'none' | 'very-low' | 'low' | 'ok' | 'high' | 'very-high' */
export function classify(bpm, { low, high } = DEFAULTS) {
  if (!bpm) return 'none';
  if (bpm < VERY_LOW) return 'very-low';
  if (bpm >= VERY_HIGH) return 'very-high';
  if (bpm < low) return 'low';
  if (bpm > high) return 'high';
  return 'ok';
}

export const QUESTIONS = [
  { id: 'chest', red: true, text: '¿Tienes dolor o presión en el pecho, o un dolor que se va al brazo, la espalda, el cuello o la mandíbula?' },
  { id: 'breath', red: true, text: '¿Te cuesta respirar estando quieto?' },
  { id: 'faint', red: true, text: '¿Te desmayaste o sientes que te vas a desmayar?' },
  { id: 'neuro', red: true, text: '¿Tienes confusión, debilidad en un lado del cuerpo, la cara caída o dificultad para hablar?' },
  { id: 'palpitations', text: '¿Sientes mareo, o el corazón muy rápido o irregular?' },
  { id: 'fever', text: '¿Tienes fiebre, vómito, diarrea o te sientes deshidratado?' },
  { id: 'exercise', text: '¿Hiciste ejercicio o un esfuerzo fuerte en los últimos 15 minutos?' },
];

/** Reglas fijas de orientación. El pulso nunca rebaja una señal de alarma. */
export function triage(answers, bpm, settings = DEFAULTS) {
  const level = classify(bpm, settings);
  if (QUESTIONS.some((q) => q.red && answers[q.id])) {
    return {
      level: 'urgent', title: 'Busca ayuda de urgencias ahora',
      text: 'Lo que describes puede ser grave, aunque tu pulso se vea normal. Llama a emergencias y no te quedes solo. No conduzcas.',
    };
  }
  if (level === 'very-low' || (level === 'very-high' && !answers.exercise)) {
    return {
      level: 'today', title: 'Busca atención médica hoy',
      text: 'La lectura está muy fuera de lo habitual en reposo. El reloj puede equivocarse, pero conviene que te revisen hoy. Si aparece dolor en el pecho, falta de aire o desmayo, llama a emergencias.',
    };
  }
  if (answers.palpitations || answers.fever) {
    return {
      level: 'today', title: 'Consulta con un médico hoy',
      text: 'Esos síntomas merecen una revisión. Descansa y no hagas esfuerzo. Si empeoran, o aparece dolor en el pecho, falta de aire o desmayo, llama a emergencias.',
    };
  }
  if ((level === 'high' || level === 'very-high') && answers.exercise) {
    return {
      level: 'repeat', title: 'Descansa y vuelve a medir',
      text: 'El esfuerzo sube el pulso. Siéntate 15 minutos y repite la medición. Si sigue alto en reposo, consulta con un médico.',
    };
  }
  if (level === 'high' || level === 'low') {
    return {
      level: 'repeat', title: 'Vuelve a medir en reposo',
      text: 'Tu pulso está fuera del rango que configuraste. Siéntate 5 minutos, ajusta el reloj y repite. Si se mantiene así, consulta con un médico. Un pulso bajo puede ser normal en deportistas o con algunos medicamentos.',
    };
  }
  return {
    level: 'none', title: 'No marcaste señales de alarma',
    text: 'Esto no descarta un problema de salud. Si te sientes mal o algo te preocupa, consulta con un médico.',
  };
}

export const cleanPhone = (s) => s.trim().replace(/(?!^\+)\D/g, '');

export function buildMessage({ bpm, time, coords } = {}) {
  let msg = 'Necesito ayuda. Por favor, llámame o ven.';
  if (bpm) msg += ` Mi última medición de pulso: ${bpm} por minuto (${time}).`;
  if (coords) {
    msg += ` Mi ubicación: https://maps.google.com/?q=${coords.latitude.toFixed(5)},${coords.longitude.toFixed(5)}`;
    if (coords.accuracy) msg += ` (margen de ${Math.round(coords.accuracy)} m)`;
  }
  return msg;
}

/** iOS necesita "?&body="; Android también lo acepta. */
export const smsLink = (phone, msg) => `sms:${cleanPhone(phone)}?&body=${encodeURIComponent(msg)}`;
